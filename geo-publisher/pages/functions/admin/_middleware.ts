import { protectAdminPage, verifyAdmin } from "../../src/access.ts";
import { serve } from "../../src/http.ts";
import type { Env } from "../../src/http.ts";

export const onRequest: PagesFunction<Env> = ({ request, env, next }) =>
  serve(async () => {
    await verifyAdmin(request, env);
    return protectAdminPage(await next());
  });
