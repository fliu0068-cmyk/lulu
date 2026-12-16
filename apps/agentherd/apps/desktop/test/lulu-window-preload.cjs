const { contextBridge, ipcRenderer } = require("electron");
const noop = () => {};
let voiceRound = 0,
  listener;

const on = (topic) => (callback) => {
  const listener = (_, value) => callback(value);
  ipcRenderer.on(topic, listener);
  return () => ipcRenderer.off(topic, listener);
};
contextBridge.exposeInMainWorld("agentherd", {
  host: {
    status: async () => ({ pet: { on: true, figure: "lulu", roam: false } }),
    pet: async () => ({ connected: true, pending: [], history: [], cards: [] }),
    voiceReply: async (text) => (text === "测试问题" ? "语音测试成功" : "错误"),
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
    voice: async (id) => {
      if (!id) return true;
      voiceRound++;
      listener?.({ id, kind: "partial", text: "转写中" });
      const text = voiceRound === 1 ? "语音草稿" : "噜噜，测试问题";
      setTimeout(() => listener?.({ id, kind: "final", text }), 300);
      return true;
    },
    onVoice: (cb) => {
      listener = cb;
      return () => {
        listener = undefined;
      };
    },
    onPose: on("pose"),
    onMouseLeave: () => noop,
    interacting: noop,
    resize: (_width, _height, _boxes, mask) => ipcRenderer.send("resize", mask),
    dragStart: noop,
    dragMove: noop,
    dragEnd: async () => false,
  },
});
