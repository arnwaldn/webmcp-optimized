import * as fs from 'fs/promises';
import {fork} from 'child_process';
import {PID_FILE, CONFIG} from './config.js';

/**
 * Check if a WebMCP server is already running by reading the PID file.
 * @returns {Promise<{running: boolean, pid?: number}>}
 */
export async function isServerRunning() {
    if (CONFIG.startMCP && CONFIG.docker) {
        return {running: true};
    }

    try {
        const pidData = await fs.readFile(PID_FILE, 'utf8');
        const pid = parseInt(pidData.trim(), 10);

        try {
            process.kill(pid, 0); // Signal 0 = existence check only
            return {running: true, pid};
        } catch {
            await fs.unlink(PID_FILE);
            return {running: false};
        }
    } catch {
        return {running: false};
    }
}

/**
 * Save current process PID to the PID file.
 */
export async function savePid() {
    try {
        await fs.writeFile(PID_FILE, process.pid.toString(), 'utf8');
        return true;
    } catch (error) {
        console.error('Error saving PID file:', error);
        return false;
    }
}

/**
 * Remove the PID file (used during shutdown).
 */
export async function removePid() {
    try {
        await fs.unlink(PID_FILE);
    } catch (err) {
        console.error('Error removing PID file:', err);
    }
}

/**
 * Fork the current process as a detached daemon.
 */
export function daemonize() {
    const args = process.argv.slice(2);

    if (!args.includes('--forked')) {
        args.push('--forked');
    }

    const child = fork(process.argv[1], args, {
        detached: true,
        stdio: 'ignore',
    });

    child.unref();

    console.error(`Server started as daemon with PID: ${child.pid}`);
    console.error(`Use '--quit' to stop the server`);
    console.error(`Use '--new' to generate a registration token`);

    if (!CONFIG.startMCP) {
        process.exit(0);
    }
}
