// Scrub the URL before loading the settings and translations.
import { readDeviceLink } from "./lib/deviceLink";
import { mount } from "svelte";
import "./app.css";

let link = readDeviceLink();
const target = document.getElementById("app")!;
window.addEventListener("hashchange", () => {
  link = readDeviceLink();
  // An approval always starts with a fresh check, even in the same tab.
  render?.(link);
});
let render: ((next: typeof link) => void) | undefined;
void import("./DevicePage.svelte").then(({ default: DevicePage }) => {
  render = mount(DevicePage, { target, props: { initial: link } }).open;
}).catch(() => {
  target.setAttribute("role", "alert");
  target.textContent = navigator.language.startsWith("ja")
    ? "承認画面を読み込めません。もう一度開いてください。"
    : "Could not load the approval page. Please open it again.";
});
