import { IConfigurationOverrides, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';

// A user-data document has no project. In particular, do not let a workspace
// select a provider or supply executable formatter configuration for it.
export function profileSetting<T>(config: IConfigurationService, key: string, overrides?: IConfigurationOverrides): T | undefined {
	const value = config.inspect<T>(key, overrides);
	return value.policyValue ?? value.userLocalValue ?? value.applicationValue ?? value.defaultValue;
}
