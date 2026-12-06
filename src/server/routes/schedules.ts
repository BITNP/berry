import type { Router } from "h3";
import { createError, defineEventHandler } from "h3";
import { Type } from "typebox";

import type { BerryApp } from "../../app.ts";
import { scheduleSpecSchema } from "../../config/settings.ts";
import {
  nonBlankString,
  parseBody,
  parseParams,
  stringIdParamSchema,
} from "../http.ts";

const scheduleKindSchema = Type.Union([
  Type.Literal("group"),
  Type.Literal("private"),
  Type.Literal(""),
]);

const createScheduleBodySchema = Type.Object({
  title: nonBlankString,
  kind: Type.Optional(scheduleKindSchema),
  chatId: Type.Optional(Type.String()),
  content: nonBlankString,
  schedule: scheduleSpecSchema,
  enabled: Type.Optional(Type.Boolean()),
});

const patchScheduleBodySchema = Type.Partial(createScheduleBodySchema);

export function registerScheduleRoutes(router: Router, berry: BerryApp): void {
  router.get(
    "/api/admin/schedules",
    defineEventHandler(async () => ({
      items: await berry.store.schedules.list(),
    })),
  );

  router.post(
    "/api/admin/schedules",
    defineEventHandler(async (event) =>
      berry.store.schedules.create(
        await parseBody(event, createScheduleBodySchema),
        berry.settings.bot.timezone,
      ),
    ),
  );

  router.patch(
    "/api/admin/schedules/:id",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, stringIdParamSchema);
      const updated = await berry.store.schedules.update(
        id,
        await parseBody(event, patchScheduleBodySchema),
        berry.settings.bot.timezone,
      );

      if (!updated) {
        throw createError({ statusCode: 404, message: "定时任务不存在" });
      }

      return updated;
    }),
  );

  router.delete(
    "/api/admin/schedules/:id",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, stringIdParamSchema);

      return { deleted: await berry.store.schedules.remove(id) };
    }),
  );

  router.post(
    "/api/admin/schedules/:id/run",
    defineEventHandler(async (event) => {
      const { id } = await parseParams(event, stringIdParamSchema);

      if (!(await berry.scheduler.triggerScheduleNow(id))) {
        throw createError({ statusCode: 404, message: "定时任务不存在" });
      }

      return { queued: true };
    }),
  );
}
