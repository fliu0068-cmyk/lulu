const { contextBridge, ipcRenderer } = require("electron");
const noop = () => {};
const on = (topic) => (callback) => {
  const listener = (_, value) => callback(value);
  ipcRenderer.on(topic, listener);
  return () => ipcRenderer.off(topic, listener);
};
contextBridge.exposeInMainWorld("agentherd", {
  host: {
    status: async () => ({ pet: { on: true, figure: "lulu", roam: false } }),
    pet: async () => ({ connected: true, pending: [], history: [], cards: [] }),
    agents: async () => [],
    mailbox: async () => ({ letters: [], sources: [] }),
    petSay: async (text) => ({
      connected: true,
      pending: [],
      history: [],
      cards: [],
      ...(text === "我有点累"
        ? { companionCue: "rest", goalReply: "歇一会儿吧。" }
        : { goalReply: "今日简报测试" }),
    }),
    tasks: async () => ({ tasks: [], items: [] }),
  },
  onEvent: on("event"),
  onConnection: () => noop,
  pet: {
    onPose: on("pose"),
    onMouseLeave: () => noop,
    interacting: noop,
    resize: (_width, _height, _boxes, mask) => ipcRenderer.send("resize", mask),
    dragStart: noop,
    dragMove: noop,
    dragEnd: async () => false,
  },
});
