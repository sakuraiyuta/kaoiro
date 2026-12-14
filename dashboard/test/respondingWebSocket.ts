export function respondingWebSocket(responseFor: (event: string) => unknown) {
  return class RespondingWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    readyState: number = RespondingWebSocket.CONNECTING;
    onopen: ((event: unknown) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;
    onmessage: ((event: unknown) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;

    constructor(public url: string) {
      setTimeout(() => {
        if (this.readyState === RespondingWebSocket.CLOSED) return;
        this.readyState = RespondingWebSocket.OPEN;
        this.onopen?.({});
      }, 0);
    }

    send(data: string): void {
      const [joinRef, ref, topic, event] = JSON.parse(data) as [
        string | null,
        string | null,
        string,
        string,
        unknown,
      ];
      const response = responseFor(event);
      setTimeout(() => {
        if (this.readyState !== RespondingWebSocket.OPEN) return;
        const reply = [
          joinRef,
          ref,
          topic,
          "phx_reply",
          { status: "ok", response },
        ];
        this.onmessage?.({ data: JSON.stringify(reply) });
      }, 0);
    }

    close(): void {
      this.readyState = RespondingWebSocket.CLOSED;
    }
  };
}
