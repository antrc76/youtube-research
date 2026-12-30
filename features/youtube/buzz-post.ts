/**
 * Sends one message to a Buzz channel by piping it into a poster script
 * (e.g. one that runs `buzz messages send --content -`). The script gets the
 * channel in POST_CHANNEL; no Buzz keys live in this app.
 */
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

/** Buzz rejects messages over 64 KiB; stay comfortably under. */
const MAX_BYTES = 60_000;
const TIMEOUT_MS = 60_000;

export function buzzEnabled(): boolean {
  return Boolean(process.env.BUZZ_CHANNEL_ID?.trim());
}

/** Split into parts Buzz will accept, preferring line breaks. */
export function splitMessage(text: string, maxBytes = MAX_BYTES): string[] {
  const parts: string[] = [];
  let part = '';
  for (const line of text.split(/(?<=\n)/)) {
    for (const ch of Buffer.byteLength(line) > maxBytes ? Array.from(line) : [line]) {
      if (part && Buffer.byteLength(part + ch) > maxBytes) {
        parts.push(part);
        part = '';
      }
      part += ch;
    }
  }
  if (part) parts.push(part);
  return parts;
}

export function postToBuzz(message: string): Promise<void> {
  const channel = process.env.BUZZ_CHANNEL_ID?.trim();
  // Without this check a poster script could fall back to some other channel.
  if (!channel) return Promise.reject(new Error('BUZZ_CHANNEL_ID is not set'));
  const command = process.env.BUZZ_POST_CMD?.trim() || path.join(homedir(), 'projects/argus/post-buzz.sh');

  return new Promise((resolve, reject) => {
    const child = spawn(/* turbopackIgnore: true */ command, [], {
      env: { ...process.env, POST_CHANNEL: channel },
      stdio: ['pipe', 'ignore', 'pipe'],
      timeout: TIMEOUT_MS,
    });
    let stderr = '';
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-500); });
    child.on('error', reject);
    child.stdin.on('error', () => {}); // reported by the exit code
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`Buzz post failed (exit ${code ?? 'timeout'}): ${stderr.trim()}`));
    });
    child.stdin.end(message);
  });
}
