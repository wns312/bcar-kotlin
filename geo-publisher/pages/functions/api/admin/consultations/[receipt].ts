import { updateConsultation } from "../../../../src/consultations.ts";
import { error } from "../../../../src/http.ts";
import type { Env } from "../../../../src/http.ts";

export const onRequest: PagesFunction<Env, "receipt", { actor: string }> = ({ request, env, params, data }) =>
  request.method === "PATCH"
    ? updateConsultation(request, env.GEO_DB!, data.actor, String(params.receipt))
    : error(405, "method_not_allowed");
