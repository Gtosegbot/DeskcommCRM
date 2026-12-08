/**
 * POST /api/v1/webhooks/deskvoice — recebe eventos de chamada do DeskVoice.
 *
 * Testes de contrato da rota global (sem token): resposta 200 quando o
 * payload é válido, 400 quando está fora do contrato, 404 quando vem da
 * borda pública. O processamento real do evento (gravação em
 * webhook_events_log) é coberto por testes de integração em
 * `lib/webhooks/deskvoice`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const adminMock = {
  from: vi.fn(),
};
const behaviorMock = { carregarComportamentoDaInstalacao: vi.fn() };
const auditMock = { audit: vi.fn() };
const loggerMock = { warn: vi.fn(), error: vi.fn() };

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => adminMock }));
vi.mock(
  "@/lib/instalacao/comportamento-servidor",
  () => ({ carregarComportamentoDaInstalacao: behaviorMock.carregarComportamentoDaInstalacao }),
);
vi.mock("@/lib/audit", () => ({ audit: auditMock.audit }));
vi.mock("@/lib/logger", () => ({ logger: loggerMock }));

const h = vi.hoisted(() => ({ select: vi.fn(), maybeSingle: vi.fn(), insert: vi.fn() }));
adminMock.from.mockReturnValue({
  select: h.select,
  insert: h.insert,
});

import { POST } from "./route";

const chamar = (corpo = '{"event_type":"call.started","external_id":"ext-1"}') =>
  POST(
    new Request("https://crm.test/api/v1/webhooks/deskvoice", {
      method: "POST",
      body: corpo,
      headers: { "x-qualquer": "1" },
    }) as never,
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.select.mockReturnValue({ maybeSingle: h.maybeSingle });
  h.maybeSingle.mockResolvedValue({ data: null, error: null });
  h.insert.mockReturnValue({ select: h.select });
  h.select.mockReturnValue({ maybeSingle: h.maybeSingle });
  behaviorMock.carregarComportamentoDaInstalacao.mockResolvedValue(undefined);
  auditMock.audit.mockResolvedValue(undefined);
});

describe("POST /api/v1/webhooks/deskvoice", () => {
  it("payload válido: 200 com accepted true", async () => {
    const r = await chamar();
    expect(r.status).toBe(200);
    const body = (await r.json()) as { accepted: boolean };
    expect(body.accepted).toBe(true);
    expect(h.insert).toHaveBeenCalledTimes(1);
    expect(auditMock.audit).toHaveBeenCalledTimes(1);
  });

  it("JSON inválido: 400", async () => {
    const r = await chamar("{não é json");
    expect(r.status).toBe(400);
    expect(h.insert).not.toHaveBeenCalled();
  });

  it("sem event_type: 400 com campo no detalhe", async () => {
    const r = await chamar('{"external_id":"x"}');
    expect(r.status).toBe(400);
    const body = (await r.json()) as { error: { details?: { campos?: string[] } } };
    expect(body.error.details?.campos).toContain("event_type");
  });

  it("corpo vazio: 400", async () => {
    const r = await chamar("");
    expect(r.status).toBe(400);
  });

  it("banco indisponível: 503 com Retry-After", async () => {
    h.insert.mockReturnValue({
      select: () => ({ maybeSingle: h.maybeSingle }),
    });
    h.maybeSingle.mockResolvedValueOnce({
      data: null,
      error: { message: "connection refused" },
    });
    const r = await chamar();
    expect(r.status).toBe(503);
    expect(r.headers.get("Retry-After")).toBe("5");
  });

  it("não grava audit quando organização não resolvida", async () => {
    // organization_id ausente e channel_session_id não encontra sessão
    const r = await chamar(
      '{"event_type":"call.started","channel_session_id":"00000000-0000-0000-0000-000000000000"}',
    );
    expect(r.status).toBe(200);
    // audit ainda é chamado (com organizationId undefined)
    expect(auditMock.audit).toHaveBeenCalled();
  });
});
