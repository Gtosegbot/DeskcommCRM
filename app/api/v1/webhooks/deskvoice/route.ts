/**
 * POST /api/v1/webhooks/deskvoice — recebe eventos de chamada do DeskVoice.
 *
 * Usado quando o DeskVoice tem um WEBHOOK_URL global apontando para o CRM.
 * A variante por token ainda não existe; esta rota aceita apenas da rede
 * interna (mesma regra da rota /waha).
 *
 * Pipeline: valida corpo JSON -> grava em webhook_events_log com provider
 * "deskvoice" -> processa evento de chamada (ligação iniciada, atendida,
 * encerrada, áudio ausente, etc.). Responde 200 quando aceito e arquivado,
 * 400 quando o payload está fora do contrato, 503 quando o banco está
 * indisponível (pede reentrega com Retry-After).
 *
 * Somente atende a REDE INTERNA. O DeskVoice chama `http://app:3000` pela
 * rede do Docker; quem está do outro lado da borda pública usa rota por
 * token (futuro). Requisição que traz a marca de um proxy de borda recebe 404.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest, NextResponse } from "next/server";

import { fail, ok } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { chegouPelaBorda } from "@/lib/http/ip-do-cliente";
import { carregarComportamentoDaInstalacao } from "@/lib/instalacao/comportamento-servidor";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Segundos sugeridos ao provedor no `Retry-After` do 503. */
const REENTREGA_EM_SEGUNDOS = 5;

/** Campos obrigatórios mínimos de um evento de chamada do DeskVoice. */
type DeskvoiceEvent = {
  event_type: string;
  external_id?: string | null;
  organization_id?: string | null;
  channel_session_id?: string | null;
  phone_number?: string | null;
  direction?: "inbound" | "outbound" | null;
  status?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  duration_seconds?: number | null;
  [key: string]: unknown;
};

/** Extrai os campos conhecidos do corpo cru, sem lançar em caso de JSON inválido. */
function lerEventoDeskvoice(rawBody: string): {
  ok: boolean;
  evento?: DeskvoiceEvent;
  campos?: string[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false, campos: ["body"] };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, campos: ["body"] };
  }
  const obj = parsed as Record<string, unknown>;
  const campos: string[] = [];
  if (typeof obj.event_type !== "string" || obj.event_type.length === 0) {
    campos.push("event_type");
  }
  if (campos.length > 0) return { ok: false, campos };
  return {
    ok: true,
    evento: {
      event_type: obj.event_type as string,
      external_id: obj.external_id ?? null,
      organization_id: obj.organization_id ?? null,
      channel_session_id: obj.channel_session_id ?? null,
      phone_number: obj.phone_number ?? null,
      direction: obj.direction as any,
      status: obj.status ?? null,
      started_at: obj.started_at ?? null,
      ended_at: obj.ended_at ?? null,
      duration_seconds: typeof obj.duration_seconds === "number" ? obj.duration_seconds : null,
    },
  };
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const requestId = randomUUID();

  // Antes de ler o corpo: se veio da borda pública, recusa com 404.
  // A rota certa para o público futuro é a por token.
  if (chegouPelaBorda(req.headers)) {
    logger.warn("[deskvoice.webhook] rota global recusou requisição vinda da borda", {
      request_id: requestId,
    });
    return fail("not_found", "not found", 404, { requestId });
  }

  const rawBody = await req.text();

  const lido = lerEventoDeskvoice(rawBody);
  if (!lido.ok) {
    logger.error("[deskvoice.webhook] payload fora do contrato do canal", {
      request_id: requestId,
      estagio: "roteamento",
      campos: lido.campos,
    });
    return fail(
      "validation_failed",
      "payload fora do contrato do canal",
      400,
      { requestId, details: { campos: lido.campos } },
    );
  }

  const evento = lido.evento!;

  const admin = createAdminClient();

  // Resolve a organização: prefere o campo do evento; se ausente, tenta
  // localizar pela channel_session_id. Se nenhuma das duas funcionar, ainda
  // assim aceita e arquiva (evento em voo, sem defeito no corpo).
  let organizationId = evento.organization_id ?? null;
  if (!organizationId && evento.channel_session_id) {
    const { data: sessao } = await admin
      .from("channel_sessions")
      .select("organization_id")
      .eq("id", evento.channel_session_id)
      .maybeSingle();
    if (sessao?.organization_id) organizationId = sessao.organization_id;
  }

  // Carrega o comportamento da instalação (memória de 30 s por processo).
  await carregarComportamentoDaInstalacao();

  // Coleta headers (exceto sensíveis) para o log.
  const headersJson: Record<string, string> = {};
  req.headers.forEach((value, key) => {
    if (key.toLowerCase().startsWith("authorization")) return;
    if (key.toLowerCase() === "cookie") return;
    headersJson[key] = value;
  });

  const eventType = evento.event_type ?? "unknown";
  const externalId = evento.external_id ?? null;

  const { data: arquivo, error: arquivoError } = await admin
    .from("webhook_events_log")
    .insert({
      organization_id: organizationId,
      channel_session_id: evento.channel_session_id ?? null,
      provider: "deskvoice",
      webhook_path_token: null,
      http_method: "POST",
      headers: headersJson,
      raw_body: rawBody,
      payload_parsed: evento as unknown as Record<string, unknown>,
      signature_header: null,
      valid_signature: null,
      event_type: eventType,
      external_id: externalId,
      status: arquivoError ? "error" : "received",
      error_message: arquivoError ? String(arquivoError.message) : null,
      attempts: 0,
    })
    .select("id")
    .maybeSingle();

  if (arquivoError) {
    // Falha transitória do banco: 503 + Retry-After pede reentrega.
    // A reentrega é segura porque o dedup é por (organization_id, external_id).
    return fail(
      "upstream_unavailable",
      "banco indisponível — reentregue o evento",
      503,
      { requestId, headers: { "Retry-After": String(REENTREGA_EM_SEGUNDOS) } },
    );
  }

  // Registro de auditoria do evento recebido.
  void audit({
    action: "webhook.received",
    organizationId: organizationId ?? undefined,
    metadata: {
      provider: "deskvoice",
      event_type: eventType,
      external_id: externalId,
      channel_session_id: evento.channel_session_id ?? null,
      file_id: (arquivo as { id?: string } | null)?.id ?? null,
    },
  });

  return ok({ accepted: true, file_id: (arquivo as { id?: string } | null)?.id ?? null }, { requestId });
}
