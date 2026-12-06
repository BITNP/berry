import { ref } from "vue";

import { apiFetch } from "../api/client.ts";

export interface ShellStatus {
  workerRunning: boolean;
  botPaused: boolean;
  botQQ: string;
  botAccount: { user_id: string; nickname: string } | null;
  gatewayHealth: { configured: boolean; reachable: boolean };
  gatewayStreamConnected: boolean;
  pendingJobs: number;
  activeBackgroundJobs: number;
  failedJobs: number;
}

const status = ref<ShellStatus | null>(null);
let inflight: Promise<void> | null = null;

export function refreshShellStatus(): Promise<void> {
  if (inflight) {
    return inflight;
  }

  inflight = apiFetch<ShellStatus>("/api/admin/status")
    .then((res) => {
      status.value = res;
    })
    .catch(() => {
      // Keep last known status on transient failures.
    })
    .finally(() => {
      inflight = null;
    });

  return inflight;
}

export const useShellStatus = () => ({
  status,
  refresh: refreshShellStatus,
});
