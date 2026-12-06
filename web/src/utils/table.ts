import { Trash2 } from "@lucide/vue";
import { NButton, NPopconfirm } from "naive-ui";
import type { VNodeChild } from "vue";
import { h } from "vue";

export const REVIEW_STATUS_OPTIONS = [
  { label: "已通过", value: "approved" },
  { label: "待审核", value: "pending" },
];

export const renderDeleteButton = (
  confirmText: string,
  onConfirm: () => void | Promise<void>,
  label = "删除",
): VNodeChild =>
  h(
    NPopconfirm,
    {
      onPositiveClick: () => {
        void onConfirm();
      },
    },
    {
      trigger: () =>
        h(
          NButton,
          {
            "size": "tiny",
            "quaternary": true,
            "type": "error",
            "aria-label": label,
            "title": label,
          },
          { icon: () => h(Trash2, { size: 13 }) },
        ),
      default: () => confirmText,
    },
  );

export const renderEditButton = (
  onClick: () => void,
  secondary = false,
): VNodeChild =>
  h(
    NButton,
    { size: "tiny", quaternary: !secondary, secondary, onClick },
    { default: () => "编辑" },
  );

export const renderRowActions = (nodes: VNodeChild[]): VNodeChild =>
  h("div", { class: "table-actions" }, nodes);
