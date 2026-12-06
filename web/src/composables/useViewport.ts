import { ref } from "vue";

const queries = new Map<number, ReturnType<typeof createMediaRef>>();

function createMediaRef(maxWidth: number) {
  const mql = window.matchMedia(`(max-width: ${maxWidth}px)`);
  const matches = ref(mql.matches);

  mql.addEventListener("change", (ev) => {
    matches.value = ev.matches;
  });

  return matches;
}

export function useIsMobile(maxWidth = 859) {
  let entry = queries.get(maxWidth);

  if (!entry) {
    entry = createMediaRef(maxWidth);
    queries.set(maxWidth, entry);
  }

  return entry;
}
