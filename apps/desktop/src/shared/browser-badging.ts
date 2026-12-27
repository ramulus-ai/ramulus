// Runs in the guest's world. Keep this self-contained and free of privileged data.
export function omitBrowserBadging() {
  const prototype = Object.getPrototypeOf(navigator);
  Reflect.deleteProperty(prototype, "setAppBadge");
  Reflect.deleteProperty(prototype, "clearAppBadge");
}
