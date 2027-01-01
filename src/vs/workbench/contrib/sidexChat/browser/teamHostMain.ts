import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { TeamHost, type HostRequest } from './teamHost.js';

const host = new TeamHost(invoke, localStorage);
type Request = { id: string; client: string; request: HostRequest };

void listen<Request>('sidex-team-request', async ({ payload }) => {
	const { id, client, request } = payload;
	const result = await host.receive(client, request).catch(() => ({ error: '后台协作请求失败，请检查任务状态' }));
	await invoke('team_host_reply', { id, result });
}, { target: 'sidex-team-host' }).then(() => invoke('team_host_ready'));
