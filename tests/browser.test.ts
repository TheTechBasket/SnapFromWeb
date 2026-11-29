import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  launch: vi.fn(),
}));

vi.mock('patchright', () => ({ chromium: { connect: mocks.connect, launch: mocks.launch } }));

import { CONTAINER_ARGS, getBrowser, isRemoteBrowser } from '@/lib/browser';
import { resetConfigCache } from '@/lib/config';

function useEnv(env: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
}

beforeEach(() => {
  mocks.launch.mockReset().mockResolvedValue({ mode: 'local' });
  mocks.connect.mockReset().mockResolvedValue({ mode: 'remote' });
  useEnv({
    BROWSER_WS_ENDPOINT: undefined,
    HEADLESS_BROWSER: undefined,
    NODE_ENV: 'production',
  });
});

afterEach(() => {
  useEnv({ BROWSER_WS_ENDPOINT: undefined, HEADLESS_BROWSER: undefined });
});

describe('getBrowser', () => {
  it('launches a local headless browser by default', async () => {
    useEnv({ HEADLESS_BROWSER: 'true' });

    await expect(getBrowser()).resolves.toEqual({ mode: 'local' });
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.launch).toHaveBeenCalledWith({
      headless: true,
      args: [...CONTAINER_ARGS],
    });
  });

  it('honours HEADLESS_BROWSER', async () => {
    useEnv({ HEADLESS_BROWSER: 'false' });

    await getBrowser();
    expect(mocks.launch).toHaveBeenCalledWith(expect.objectContaining({ headless: false }));
  });

  it('connects to the browser host when BROWSER_WS_ENDPOINT is set', async () => {
    useEnv({ BROWSER_WS_ENDPOINT: 'ws://browser:3000/abc123' });

    await expect(getBrowser()).resolves.toEqual({ mode: 'remote' });
    expect(mocks.launch).not.toHaveBeenCalled();
    expect(mocks.connect).toHaveBeenCalledWith(
      'ws://browser:3000/abc123',
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
  });

  it('treats an empty endpoint as a local launch', async () => {
    useEnv({ BROWSER_WS_ENDPOINT: '' });

    await getBrowser();
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.launch).toHaveBeenCalledTimes(1);
  });

  it('ignores launch flags in sidecar mode', async () => {
    useEnv({ BROWSER_WS_ENDPOINT: 'ws://browser:3000/abc123' });

    await getBrowser({ headless: false, args: ['--should-be-ignored'] });
    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.launch).not.toHaveBeenCalled();
  });

  it('explains how to fix a missing browser in the app-only image', async () => {
    useEnv({ HEADLESS_BROWSER: 'true' });
    mocks.launch.mockRejectedValue(
      new Error(
        "browserType.launch: Executable doesn't exist at /ms-playwright/chromium-1243/chrome-linux/chrome",
      ),
    );

    await expect(getBrowser()).rejects.toThrow(/BROWSER_WS_ENDPOINT/);
  });

  it('passes other launch failures through unchanged', async () => {
    useEnv({ HEADLESS_BROWSER: 'true' });
    mocks.launch.mockRejectedValue(new Error('Failed to launch: out of memory'));

    await expect(getBrowser()).rejects.toThrow('Failed to launch: out of memory');
  });
});

describe('isRemoteBrowser', () => {
  it('reflects the configured endpoint', () => {
    useEnv({ BROWSER_WS_ENDPOINT: 'ws://browser:3000/abc' });
    expect(isRemoteBrowser()).toBe(true);

    useEnv({ BROWSER_WS_ENDPOINT: undefined });
    expect(isRemoteBrowser()).toBe(false);
  });
});
