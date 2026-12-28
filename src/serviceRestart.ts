import { LAUNCH_LABEL } from './setup.js';
import { restartCommands, WIN_SERVE_TASK } from './winTasks.js';

export interface ServeRestart {
  /** What is restarted, for notes and results (`com.development-hub` / the Task Scheduler task). */
  label: string;
  /** Commands to run in order; the restart worked when every one exits 0. */
  commands: { cmd: string; args: string[] }[];
  /** How to install the service when the restart fails. */
  hint: string;
}

/**
 * How the supervisor restarts `hub serve`: macOS `launchctl kickstart -k` of its LaunchAgent (uid's gui domain),
 * Windows a kill of its process tree plus `schtasks /Run` (see winTasks.ts). Null where the hub installs no service.
 */
export function serveRestart(uid: number, platform: NodeJS.Platform = process.platform): ServeRestart | null {
  if (platform === 'darwin') {
    return {
      label: LAUNCH_LABEL,
      commands: [{ cmd: 'launchctl', args: ['kickstart', '-k', `gui/${String(uid)}/${LAUNCH_LABEL}`] }],
      hint: 'is the serve agent installed? hub setup',
    };
  }
  if (platform === 'win32') {
    return { label: WIN_SERVE_TASK, commands: restartCommands(WIN_SERVE_TASK), hint: 'is the serve task installed? hub setup' };
  }
  return null;
}

/** One line per command, as notes show them. */
export const describeCommand = (c: { cmd: string; args: string[] }): string =>
  c.cmd === 'powershell.exe' ? 'kill the running hub serve process tree' : `${c.cmd} ${c.args.join(' ')}`;
