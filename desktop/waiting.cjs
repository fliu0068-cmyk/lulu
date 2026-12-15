"use strict";

// The pet shows its "waiting" mood while a native dialog is asking the owner
// for a decision. Dialogs can overlap (pick a folder, then confirm using it),
// so only the first open dialog turns the mood on and only the last one turns
// it off. Kept out of main.cjs so the counting can be tested without Electron.
function createWaiting(notify) {
  let open = 0;
  return {
    get open() {
      return open;
    },
    async whileWaiting(task) {
      if (++open === 1) notify(true);
      try {
        return await task();
      } finally {
        if (--open === 0) notify(false);
      }
    },
  };
}

module.exports = { createWaiting };
