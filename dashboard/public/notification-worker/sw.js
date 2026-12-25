const tag = "kaoiro:wait";
const copy = {
  en: ["Kaoiro", "An agent may need your attention.",
    "The wait appears to have ended", "Turn ended", "Action requested",
    "waiting for input", "waiting for permission", "waiting for an answer"],
  ja: ["Kaoiro", "エージェントが応答を待っている可能性があります。",
    "待ちは終了したようです", "ターン終了", "操作依頼",
    "入力待ち", "許可待ち", "回答待ち"],
};
const kinds = ["waiting_input", "waiting_permission", "waiting_question"];

async function show(wait, language, confirmed = true) {
  const words = copy[language === "ja" ? "ja" : "en"];
  const index = kinds.indexOf(wait?.kind);
  const title = index < 0 ? words[0] :
    `${words[index === 0 ? 3 : 4]} - ${wait.name}`;
  const body = index < 0 ? words[confirmed ? 2 : 1] : words[5 + index];
  const recent = await self.registration.getNotifications({ tag })
    .catch(() => []);
  const now = Date.now();
  await self.registration.showNotification(title, {
    tag, body, data: now,
    renotify: (index >= 0 || !confirmed) && !recent.some((notification) =>
      notification.title === title && notification.body === body &&
      now - notification.data < 3000),
  });
}

self.addEventListener("message", (event) => {
  if (event.data?.type === "kaoiro:wait") {
    event.waitUntil(show(event.data.wait, event.data.language));
  }
});

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let result;
    try {
      const subscription = await self.registration.pushManager.getSubscription();
      const hash = await crypto.subtle.digest("SHA-256",
        new TextEncoder().encode(subscription.endpoint));
      const device = Array.from(new Uint8Array(hash),
        (byte) => byte.toString(16).padStart(2, "0")).join("");
      const response = await fetch("/api/push/wait", {
        credentials: "same-origin", cache: "no-store", redirect: "error",
        signal: AbortSignal.timeout(2000), headers: { "x-push-device": device },
      });
      if (response.ok) {
        const data = await response.json();
        if (data.language === "en" || data.language === "ja") result = data;
      }
    } catch {
      // Every provider wake still gets a visible notification.
    }
    const browser = navigator.languages.find((lang) => /^(en|ja)\b/i.test(lang));
    await show(result?.wait, result?.language ?? browser?.slice(0, 2), !!result);
  })());
});

self.addEventListener("notificationclick", (event) => {
  if (event.notification.tag !== tag) return;
  event.notification.close();
  event.waitUntil(self.clients.openWindow("/"));
});
