import { useRoute, useRouter } from "vue-router";

export function useQuerySync() {
  const route = useRoute();
  const router = useRouter();

  function replaceQuery(next: Record<string, string | null | undefined>) {
    const clean: Record<string, string> = {};

    for (const [k, v] of Object.entries(next)) {
      const trimmed = v?.trim();

      if (trimmed) {
        clean[k] = trimmed;
      }
    }

    const curKeys = Object.keys(route.query).filter((k) => {
      const v = route.query[k];

      return typeof v === "string" && v !== "";
    });
    const nextKeys = Object.keys(clean);

    if (
      curKeys.length !== nextKeys.length ||
      !nextKeys.every((k) => route.query[k] === clean[k])
    ) {
      void router.replace({ query: clean });
    }
  }

  return { route, router, replaceQuery };
}
