// A connection's listeners belong to that connection, including document
// listeners and callbacks into elements removed by a server-rendered swap.
export function eventScope() {
  const removals = new Set();
  return {
    on(target, name, callback, options) {
      target.addEventListener(name, callback, options);
      // A listener can end early, for example when leaving the top of a list.
      const remove = () => {
        if (removals.delete(remove)) target.removeEventListener(name, callback, options);
      };
      removals.add(remove);
      return remove;
    },
    disconnect() {
      removals.forEach(remove => remove());
    },
  };
}
