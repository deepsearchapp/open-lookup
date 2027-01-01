const { env } = process;
const names = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"];

/** Whether requests go through a proxy. Anything that connects directly, such as DNS, can't be expected to work then. */
export function usesProxy(): boolean {
  return env.NODE_USE_ENV_PROXY === "1" && names.some((name) => env[name]);
}

/**
 * Cloud agents and many companies reach the internet only through a proxy. Node.js ignores it unless told to use it.
 * Node.js 22 decides this only when it starts, so there this runs the command again and doesn't return.
 */
export async function useProxyFromEnvironment(): Promise<void> {
  const set = names.filter((name) => env[name]);
  // As in curl, the address doesn't need http:// in front.
  const proxies = Object.fromEntries(set.map((name) => [name, env[name]!.includes("://") ? env[name]! : `http://${env[name]}`]));
  const isUsable = set.length > 0 && Object.values(proxies).every((url) => /^https?:/i.test(url) && URL.canParse(url));
  if (!isUsable || env.NODE_USE_ENV_PROXY) return;

  Object.assign(env, proxies, { NODE_USE_ENV_PROXY: "1" });
  const { setGlobalProxyFromEnv } = (await import("node:http")) as { setGlobalProxyFromEnv?: () => void };
  if (setGlobalProxyFromEnv) setGlobalProxyFromEnv();
  else if (process.allowedNodeEnvironmentFlags.has("--use-env-proxy")) {
    const args = [...process.execArgv, "--disable-warning=UNDICI-EHPA", ...process.argv.slice(1)];
    // The new process takes the place of this one, so whoever stops this one stops it. On Windows that isn't possible.
    if (process.platform !== "win32") process.execve!(process.execPath, [process.execPath, ...args]);
    const { spawnSync } = await import("node:child_process");
    process.exit(spawnSync(process.execPath, args, { stdio: "inherit" }).status ?? 1);
  } else {
    delete env.NODE_USE_ENV_PROXY;
    process.stderr.write(`Node.js ${process.version} can't use ${set[0]}. If requests fail, update Node.js.\n`);
  }
}
