// App-wide short notices ("진단 정보를 복사했습니다") without prop drilling.
export interface Notice {
  id: number;
  text: string;
  kind: "info" | "error";
}

type Listener = (n: Notice) => void;
const listeners = new Set<Listener>();
let seq = 0;

export function notify(text: string, kind: Notice["kind"] = "info") {
  const n = { id: ++seq, text, kind };
  listeners.forEach((l) => l(n));
}

export function onNotify(l: Listener) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}
