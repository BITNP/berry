<script setup lang="ts" generic="T extends object">
import {
  NDynamicTags,
  NFormItem,
  NInput,
  NInputNumber,
  NSelect,
  NSwitch,
} from "naive-ui";

export interface SettingFieldDef {
  key: string;
  label: string;
  kind:
    | "text"
    | "password"
    | "number"
    | "textarea"
    | "select"
    | "tags"
    | "bunkoFolder";
  placeholder?: string;
  min?: number;
  max?: number;
  step?: number;
  rows?: number;
  options?: { label: string; value: string }[];
  fullWidth?: boolean;
}

export interface SettingToggleDef {
  key: string;
  label: string;
  desc?: string;
}

defineProps<{
  fields?: readonly SettingFieldDef[];
  toggles?: readonly SettingToggleDef[];
  cols?: 2 | 3;
  bunkoFolderOptions?: { label: string; value: string }[];
}>();

const model = defineModel<T>("model", { required: true });

const getVal = (key: string): unknown =>
  (model.value as Record<string, unknown>)[key];

function setVal(key: string, value: unknown) {
  model.value = { ...model.value, [key]: value };
}
</script>

<template>
  <div>
    <div
      v-if="fields?.length"
      :class="cols === 3 ? 'form-grid-3' : 'form-grid-2'"
    >
      <NFormItem
        v-for="f in fields"
        :key="f.key"
        :class="{ 'span-all': f.fullWidth }"
        :label="f.label"
      >
        <NInput
          v-if="f.kind === 'text' || f.kind === 'password'"
          :placeholder="f.placeholder"
          :show-password-on="f.kind === 'password' ? 'click' : undefined"
          :type="f.kind === 'password' ? 'password' : 'text'"
          :value="(getVal(f.key) as string) ?? ''"
          @update:value="(v) => setVal(f.key, v)"
        />
        <NInput
          v-else-if="f.kind === 'textarea'"
          :placeholder="f.placeholder"
          :rows="f.rows ?? 3"
          type="textarea"
          :value="(getVal(f.key) as string) ?? ''"
          @update:value="(v) => setVal(f.key, v)"
        />
        <NInputNumber
          v-else-if="f.kind === 'number'"
          class="w-full"
          :max="f.max"
          :min="f.min"
          :step="f.step"
          :value="(getVal(f.key) as number) ?? 0"
          @update:value="(v) => setVal(f.key, v ?? 0)"
        />
        <NSelect
          v-else-if="f.kind === 'select'"
          :options="f.options"
          :value="(getVal(f.key) as string) ?? ''"
          @update:value="(v) => setVal(f.key, v)"
        />
        <NDynamicTags
          v-else-if="f.kind === 'tags'"
          :value="(getVal(f.key) as string[]) ?? []"
          @update:value="(v: string[]) => setVal(f.key, v)"
        />
        <template v-else-if="f.kind === 'bunkoFolder'">
          <NSelect
            v-if="(bunkoFolderOptions?.length ?? 0) > 1"
            clearable
            filterable
            :options="bunkoFolderOptions"
            :placeholder="f.placeholder ?? '选择目录（留空写根目录）'"
            :value="(getVal(f.key) as string) ?? ''"
            @update:value="(v) => setVal(f.key, v ?? '')"
          />
          <NInput
            v-else
            :placeholder="f.placeholder ?? '可选目录 UUID（留空写根目录）'"
            :value="(getVal(f.key) as string) ?? ''"
            @update:value="(v) => setVal(f.key, v)"
          />
        </template>
      </NFormItem>
    </div>

    <div v-if="toggles?.length" class="toggle-list">
      <div v-for="t in toggles" :key="t.key" class="toggle-row">
        <div>
          <div>{{ t.label }}</div>
          <div v-if="t.desc" class="sub-note muted">{{ t.desc }}</div>
        </div>
        <NSwitch
          :value="Boolean(getVal(t.key))"
          @update:value="(v) => setVal(t.key, v)"
        />
      </div>
    </div>
  </div>
</template>

<style scoped>
.span-all {
  grid-column: 1 / -1;
}

.toggle-list {
  display: flex;
  flex-direction: column;
  margin-top: 4px;
  border-top: 1px solid var(--berry-border);
}

.toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
  border-bottom: 1px solid var(--berry-border);
}

.toggle-row:last-child {
  padding-bottom: 2px;
  border-bottom: none;
}
</style>
