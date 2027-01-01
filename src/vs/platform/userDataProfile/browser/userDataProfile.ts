/*---------------------------------------------------------------------------------------------
 *  SideX - Profile registry backed by the Rust `sidex-profiles` crate.
 *--------------------------------------------------------------------------------------------*/

import { BroadcastDataChannel } from '../../../base/browser/broadcast.js';
import { raceTimeout } from '../../../base/common/async.js';
import { revive } from '../../../base/common/marshalling.js';
import { UriDto } from '../../../base/common/uri.js';
import { IEnvironmentService } from '../../environment/common/environment.js';
import { IFileService } from '../../files/common/files.js';
import { ILogService } from '../../log/common/log.js';
import { IUriIdentityService } from '../../uriIdentity/common/uriIdentity.js';
import {
	DidChangeProfilesEvent,
	IUserDataProfile,
	IUserDataProfilesService,
	reviveProfile,
	StoredProfileAssociations,
	StoredUserDataProfile,
	UserDataProfilesService
} from '../common/userDataProfile.js';

type BroadcastedProfileChanges = UriDto<Omit<DidChangeProfilesEvent, 'all'>>;

const PROFILES_CHANGED_EVENT = 'sidex://profiles/changed';

interface TauriBindings {
	invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
	listen(event: string, handler: (e: { payload: unknown }) => void): Promise<() => void>;
}

async function loadTauri(): Promise<TauriBindings | undefined> {
	if (!('__TAURI_INTERNALS__' in globalThis)) {
		return undefined;
	}
	try {
		const [core, event] = await Promise.all([import('@tauri-apps/api/core'), import('@tauri-apps/api/event')]);
		return { invoke: core.invoke, listen: event.listen };
	} catch {
		return undefined;
	}
}

export class BrowserUserDataProfilesService extends UserDataProfilesService implements IUserDataProfilesService {
	private readonly changesBroadcastChannel: BroadcastDataChannel<BroadcastedProfileChanges>;
	private readonly _tauri: Promise<TauriBindings | undefined>;
	/** False if startup must use the cache without writing it back over an unread registry. */
	readonly ready: Promise<boolean>;
	private _isHydrating = false;

	constructor(
		@IEnvironmentService environmentService: IEnvironmentService,
		@IFileService fileService: IFileService,
		@IUriIdentityService uriIdentityService: IUriIdentityService,
		@ILogService logService: ILogService
	) {
		super(environmentService, fileService, uriIdentityService, logService);

		this._tauri = loadTauri();
		this.changesBroadcastChannel = this._register(
			new BroadcastDataChannel<BroadcastedProfileChanges>(`${UserDataProfilesService.PROFILES_KEY}.changes`)
		);
		this._register(
			this.changesBroadcastChannel.onDidReceiveData(changes => {
				try {
					this._profilesObject = undefined;
					const added = changes.added.map(p => reviveProfile(p, this.profilesHome.scheme));
					const removed = changes.removed.map(p => reviveProfile(p, this.profilesHome.scheme));
					const updated = changes.updated.map(p => reviveProfile(p, this.profilesHome.scheme));

					this.updateTransientProfiles(
						added.filter(a => a.isTransient),
						removed.filter(a => a.isTransient),
						updated.filter(a => a.isTransient)
					);

					this._onDidChangeProfiles.fire({
						added,
						removed,
						updated,
						all: this.profiles
					});
				} catch (_error) {
					/* ignore */
				}
			})
		);

		this.ready = this.hydrateFromDisk();
		void this.subscribeToDiskChanges();
	}

	private updateTransientProfiles(
		added: IUserDataProfile[],
		removed: IUserDataProfile[],
		updated: IUserDataProfile[]
	): void {
		if (added.length) {
			this.transientProfilesObject.profiles.push(...added);
		}
		if (removed.length || updated.length) {
			const allTransientProfiles = this.transientProfilesObject.profiles;
			this.transientProfilesObject.profiles = [];
			for (const profile of allTransientProfiles) {
				if (removed.some(p => profile.id === p.id)) {
					continue;
				}
				this.transientProfilesObject.profiles.push(updated.find(p => profile.id === p.id) ?? profile);
			}
		}
	}

	private async hydrateFromDisk(): Promise<boolean> {
		if (this._isHydrating) {
			return false;
		}
		this._isHydrating = true;
		try {
			const { PROFILES_KEY, PROFILE_ASSOCIATIONS_KEY } = UserDataProfilesService;
			const oldProfiles = localStorage.getItem(PROFILES_KEY);
			const oldAssociations = localStorage.getItem(PROFILE_ASSOCIATIONS_KEY);
			// Race only the reads. A late IPC reply must never mutate the selected profile.
			const snapshot = await raceTimeout(this._tauri.then(tauri => tauri ? Promise.all([
				tauri.invoke<StoredUserDataProfile[]>('profiles_load'),
				tauri.invoke<StoredProfileAssociations>('profiles_load_associations')
			]) : null), 1000);
			if (snapshot === null) {
				return true; // Browser only, localStorage is authoritative.
			}
			if (!snapshot || !Array.isArray(snapshot[0]) || !snapshot[1]) {
				this.logService.warn('[sidex-profiles] registry unavailable, using cached profiles');
				return false;
			}
			// A local edit or another window may have updated either half while we read.
			if (oldProfiles !== localStorage.getItem(PROFILES_KEY) || oldAssociations !== localStorage.getItem(PROFILE_ASSOCIATIONS_KEY)) {
				this._profilesObject = undefined;
				return false;
			}
			const encodedProfiles = JSON.stringify(snapshot[0]);
			const encodedAssociations = JSON.stringify(snapshot[1]);
			if (oldProfiles !== encodedProfiles) {
				localStorage.setItem(PROFILES_KEY, encodedProfiles);
			}
			if (oldAssociations !== encodedAssociations) {
				localStorage.setItem(PROFILE_ASSOCIATIONS_KEY, encodedAssociations);
			}
			this._profilesObject = undefined;
			return true;
		} catch (error) {
			this.logService.warn('[sidex-profiles] hydrate failed', error);
			return false;
		} finally {
			this._isHydrating = false;
		}
	}

	private async subscribeToDiskChanges(): Promise<void> {
		const tauri = await this._tauri;
		if (!tauri) {
			return;
		}
		try {
			const unlisten = await tauri.listen(PROFILES_CHANGED_EVENT, () => {
				void this.hydrateFromDisk();
			});
			this._register({ dispose: () => unlisten() });
		} catch (error) {
			this.logService.warn('[sidex-profiles] listen failed', error);
		}
	}

	private async mirrorToDisk(command: string, payload: Record<string, unknown>): Promise<void> {
		const tauri = await this._tauri;
		if (!tauri) {
			return;
		}
		try {
			await tauri.invoke(command, payload);
		} catch (error) {
			this.logService.warn(`[sidex-profiles] ${command} failed`, error);
		}
	}

	protected override getStoredProfiles(): StoredUserDataProfile[] {
		try {
			const value = localStorage.getItem(UserDataProfilesService.PROFILES_KEY);
			if (value) {
				return revive(JSON.parse(value));
			}
		} catch (error) {
			this.logService.error(error);
		}
		return [];
	}

	protected override triggerProfilesChanges(
		added: IUserDataProfile[],
		removed: IUserDataProfile[],
		updated: IUserDataProfile[]
	) {
		super.triggerProfilesChanges(added, removed, updated);
		this.changesBroadcastChannel.postData({ added, removed, updated });
	}

	protected override saveStoredProfiles(storedProfiles: StoredUserDataProfile[]): void {
		localStorage.setItem(UserDataProfilesService.PROFILES_KEY, JSON.stringify(storedProfiles));
		void this.mirrorToDisk('profiles_save', { profiles: storedProfiles });
	}

	protected override getStoredProfileAssociations(): StoredProfileAssociations {
		try {
			const value = localStorage.getItem(UserDataProfilesService.PROFILE_ASSOCIATIONS_KEY);
			if (value) {
				return JSON.parse(value);
			}
		} catch (error) {
			this.logService.error(error);
		}
		return {};
	}

	protected override saveStoredProfileAssociations(storedProfileAssociations: StoredProfileAssociations): void {
		localStorage.setItem(UserDataProfilesService.PROFILE_ASSOCIATIONS_KEY, JSON.stringify(storedProfileAssociations));
		void this.mirrorToDisk('profiles_save_associations', { value: storedProfileAssociations });
	}
}
