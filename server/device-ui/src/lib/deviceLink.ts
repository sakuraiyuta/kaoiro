const key = "kaoiro:device-login";

export function readDeviceLink() {
  const url = new URL(location.href);
  const code = new URLSearchParams(url.hash.slice(1)).get("code");
  const error = url.searchParams.get("auth_error");
  try {
    history.replaceState(null, "", "/device");
  } catch {
    return null;
  }

  let saved = null;
  try {
    const value = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    // An unfinished approval from the old dashboard must not reopen there.
    sessionStorage.removeItem("kaoiro:device");
    if (url.searchParams.get("resume") === "1") saved = value;
  } catch {
    // Storage can be disabled, including access to the property itself.
  }
  return { code: code ?? saved, error };
}

export function rememberCode(event: MouseEvent, code: string) {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey ||
      event.metaKey || event.shiftKey || event.altKey) return;
  try {
    sessionStorage.setItem(key, code.trim());
  } catch {
    // The operator can type it again after login.
  }
}
