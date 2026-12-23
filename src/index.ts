import { AsyncLocalStorage } from "node:async_hooks";
import {
  procoreFailureKind,
  recordProcoreProblem,
  recordProcoreSuccess,
  type ProcoreFailureKind,
} from "./healthLog";

export class ProcoreError extends Error {
  constructor(
    public readonly code: string,
    public readonly outcome: "rejected" | "unknown" = "rejected",
    public readonly httpStatus?: number,
    options?: ErrorOptions,
  ) {
    super(`Procore request failed: ${code}`, options);
    this.name = "ProcoreError";
  }
}

/* Per operation: whether it got as far as asking Procore. A failure before
 * that is a mistake in the caller's own input, and says nothing about
 * Procore. */
const operation = new AsyncLocalStorage<{ asked: boolean }>();
const asking = () => {
  const call = operation.getStore();
  if (call) call.asked = true;
};
const LIMIT_CODES = new Set(["ITEM_LIMIT", "PAGE_LIMIT", "RESPONSE_TOO_LARGE"]);
/* What a failure says about Procore, for `@absolutejs/procore/health`. */
const failureKind = (error: unknown): ProcoreFailureKind => {
  if (!(error instanceof ProcoreError)) return procoreFailureKind(error);
  if (error.httpStatus !== undefined) {
    const kind = procoreFailureKind(error);
    return kind === "credentials" && error.httpStatus === 403
      ? "permission"
      : kind;
  }
  if (error.code === "UNAVAILABLE" || error.code === "UPLOAD_UNAVAILABLE")
    return procoreFailureKind(error) === "timeout" ? "timeout" : "down";
  if (error.code === "INVALID_TOKEN") return "credentials";
  if (LIMIT_CODES.has(error.code)) return "configuration";
  if (error.code === "UNSAFE_UPLOAD_DESTINATION") return "unsafe";
  return "protocol";
};
const timedOut = () =>
  new DOMException("Procore request timed out", "TimeoutError");
export type ProcoreEnvironment = "sandbox" | "production";
export type Reference = { id: string; name: string };
export type Project = Reference & {
  companyId: string;
  active: boolean | null;
  number: string | null;
  timeZone: string | null;
};
export type CostCode = Reference & { code: string | null };
export type Contract = {
  id: string;
  title: string | null;
  number: string | null;
  status: string | null;
  type: string | null;
};
export type DeliveryLogInput = {
  date: string;
  contents: string;
  comments: string;
  deliveryFrom: string;
  trackingNumber: string;
  timeHour: number;
  timeMinute: number;
  uploadIds?: string[];
  vendorId?: string;
  locationId?: string;
};
export type DeliveryLog = DeliveryLogInput & {
  id: string;
  status: string | null;
  attachments: { id: string; name: string; uploadId: string | null }[];
};
const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new ProcoreError("INVALID_RESPONSE");
  return v as Record<string, unknown>;
};
const id = (v: unknown): string => {
  if (typeof v === "number" && Number.isSafeInteger(v) && v > 0)
    return String(v);
  if (typeof v === "string" && /^[1-9][0-9]{0,18}$/.test(v)) return v;
  throw new ProcoreError("INVALID_ID");
};
const text = (v: unknown): string => {
  if (typeof v !== "string" || v.length > 20000)
    throw new ProcoreError("INVALID_RESPONSE");
  return v;
};
const nullable = (v: unknown) => (v == null ? null : text(v));
const reference = (v: unknown): Reference => {
  const r = object(v);
  return { id: id(r.id), name: text(r.name) };
};
const project = (v: unknown): Project => {
  const r = object(v);
  if (r.active != null && typeof r.active !== "boolean")
    throw new ProcoreError("INVALID_RESPONSE");
  return {
    ...reference(v),
    companyId: id(object(r.company).id),
    active: r.active == null ? null : (r.active as boolean),
    number: nullable(r.project_number),
    timeZone: nullable(r.tz_name ?? r.time_zone),
  };
};
const costCode = (v: unknown): CostCode => {
  const r = object(v);
  return { ...reference(v), code: nullable(r.full_code ?? r.code) };
};
const contract = (v: unknown): Contract => {
  const r = object(v);
  return {
    id: id(r.id),
    title: nullable(r.title),
    number: nullable(r.number),
    status: nullable(r.status),
    type: nullable(r.type),
  };
};
const uploadId = (v: unknown): string => {
  if (
    typeof v !== "string" ||
    !(/^[0-9A-HJKMNP-TV-Z]{26}$/i.test(v) || /^[a-f0-9-]{36}$/i.test(v))
  )
    throw new ProcoreError("INVALID_UPLOAD_ID");
  return v;
};
const clockPart = (v: unknown, max: number): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > max)
    throw new ProcoreError("INVALID_TIME");
  return v;
};
const attachments = (v: unknown) => {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > 100)
    throw new ProcoreError("INVALID_ATTACHMENTS");
  return v.map((item) => {
    const a = object(item);
    let uuid: string | null = null;
    try {
      uuid = uploadId(
        new URL(text(a.url)).pathname.split("/").filter(Boolean).at(-1),
      );
    } catch {}
    return { id: id(a.id), name: text(a.name ?? a.filename), uploadId: uuid };
  });
};
const log = (v: unknown): DeliveryLog => {
  const r = object(v);
  return {
    id: id(r.id),
    date: text(r.date),
    contents: text(r.contents),
    comments: text(r.comments ?? ""),
    deliveryFrom: text(r.delivery_from ?? ""),
    trackingNumber: text(r.tracking_number ?? ""),
    status: nullable(r.status),
    timeHour: clockPart(r.time_hour, 23),
    timeMinute: clockPart(r.time_minute, 59),
    attachments: attachments(r.attachments),
    ...(r.vendor ? { vendorId: id(object(r.vendor).id) } : {}),
    ...(r.location ? { locationId: id(object(r.location).id) } : {}),
  };
};
const date = (v: string) => {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
    !Number.isFinite(Date.parse(v)) ||
    new Date(v).toISOString().slice(0, 10) !== v
  )
    throw new ProcoreError("INVALID_DATE");
  return v;
};
export function deliveryLogPayload(input: DeliveryLogInput) {
  for (const value of [
    input.contents,
    input.comments,
    input.deliveryFrom,
    input.trackingNumber,
  ]) {
    if (typeof value !== "string" || value.length > 10000)
      throw new ProcoreError("INVALID_INPUT");
  }
  if (!input.contents.trim() || !input.trackingNumber.trim())
    throw new ProcoreError("INVALID_INPUT");
  if (
    input.uploadIds &&
    (!Array.isArray(input.uploadIds) ||
      input.uploadIds.length > 10 ||
      new Set(input.uploadIds).size !== input.uploadIds.length)
  )
    throw new ProcoreError("INVALID_UPLOADS");
  return {
    delivery_log: {
      date: date(input.date),
      time_hour: clockPart(input.timeHour, 23),
      time_minute: clockPart(input.timeMinute, 59),
      ...(input.uploadIds ? { upload_ids: input.uploadIds.map(uploadId) } : {}),
      contents: input.contents,
      comments: input.comments,
      delivery_from: input.deliveryFrom,
      tracking_number: input.trackingNumber,
      ...(input.vendorId ? { vendor_id: id(input.vendorId) } : {}),
      ...(input.locationId ? { location_id: id(input.locationId) } : {}),
    },
  };
}
export type ProcoreOptions = {
  environment: ProcoreEnvironment;
  signal?: AbortSignal;
  accessToken: () => Promise<string>;
  fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  maxBytes?: number;
  maxPages?: number;
  maxItems?: number;
};
export function createProcoreClient(options: ProcoreOptions) {
  /* Each operation records its outcome; an abort of the caller's signal and
   * the caller's own input mistakes aren't recorded. */
  const watch =
    <Args extends unknown[], Result>(
      name: string,
      run: (...args: Args) => Promise<Result>,
    ) =>
    (...args: Args): Promise<Result> => {
      const call = { asked: false };
      return operation.run(call, async () => {
        try {
          const result = await run(...args);
          recordProcoreSuccess("api", name);
          return result;
        } catch (error) {
          if (call.asked && !options.signal?.aborted)
            recordProcoreProblem("api", name, failureKind(error));
          throw error;
        }
      });
    };
  if (!["sandbox", "production"].includes(options.environment))
    throw new ProcoreError("INVALID_ENVIRONMENT");
  const origin =
    options.environment === "sandbox"
      ? "https://sandbox.procore.com"
      : "https://api.procore.com";
  const timeout = options.timeoutMs ?? 15000,
    maxBytes = options.maxBytes ?? 4194304,
    maxPages = options.maxPages ?? 20,
    maxItems = options.maxItems ?? 10000;
  for (const n of [timeout, maxBytes, maxPages, maxItems])
    if (!Number.isSafeInteger(n) || n < 1)
      throw new ProcoreError("INVALID_LIMIT");
  async function request(
    path: string,
    companyId: string | undefined,
    body?: unknown,
  ) {
    options.signal?.throwIfAborted();
    asking();
    const token = await options.accessToken();
    options.signal?.throwIfAborted();
    if (!token || /[\r\n]/.test(token)) throw new ProcoreError("INVALID_TOKEN");
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(timedOut()), timeout);
    const write = body !== undefined;
    try {
      const r = await (options.fetch ?? globalThis.fetch)(origin + path, {
        method: write ? "POST" : "GET",
        redirect: "error",
        signal: options.signal
          ? AbortSignal.any([controller.signal, options.signal])
          : controller.signal,
        headers: {
          Authorization: "Bearer " + token,
          Accept: "application/json",
          ...(companyId ? { "Procore-Company-Id": id(companyId) } : {}),
          ...(write ? { "Content-Type": "application/json" } : {}),
        },
        ...(write ? { body: JSON.stringify(body) } : {}),
      });
      if (!r.ok) {
        await r.body?.cancel();
        throw new ProcoreError(
          "HTTP_" + r.status,
          write && ![400, 401, 403, 404, 405, 422, 429].includes(r.status)
            ? "unknown"
            : "rejected",
          r.status,
        );
      }
      if (!r.body) throw new ProcoreError("INVALID_RESPONSE");
      const reader = r.body.getReader(),
        chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > maxBytes) throw new ProcoreError("RESPONSE_TOO_LARGE");
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new ProcoreError("INVALID_RESPONSE");
      }
      return { value, headers: r.headers };
    } catch (e) {
      if (e instanceof ProcoreError) {
        if (write && e.httpStatus === undefined)
          throw new ProcoreError(e.code, "unknown");
        throw e;
      }
      throw new ProcoreError(
        "UNAVAILABLE",
        write ? "unknown" : "rejected",
        undefined,
        { cause: e },
      );
    } finally {
      clearTimeout(timer);
    }
  }
  async function list<T extends { id: string }>(
    path: string,
    companyId: string | undefined,
    query: Record<string, string>,
    decode: (v: unknown) => T,
    envelope = false,
  ) {
    const rows: T[] = [],
      seen = new Set<string>();
    for (let page = 1; page <= maxPages; page++) {
      const params = new URLSearchParams({
        ...query,
        page: String(page),
        per_page: "100",
      });
      const r = await request(path + "?" + params, companyId);
      const data = envelope ? object(r.value).data : r.value;
      if (!Array.isArray(data)) throw new ProcoreError("INVALID_RESPONSE");
      for (const value of data) {
        const row = decode(value);
        if (seen.has(row.id)) throw new ProcoreError("DUPLICATE_PAGE");
        seen.add(row.id);
        rows.push(row);
        if (rows.length > maxItems) throw new ProcoreError("ITEM_LIMIT");
      }
      // Never follow provider-supplied links with a bearer token; only advance the
      // documented page parameter on the original scoped endpoint.
      const link = r.headers.get("link");
      const next = !!link && /rel\s*=\s*"?next"?/i.test(link);
      const total = r.headers.get("total");
      if (
        total !== null &&
        (!/^\d+$/.test(total) || !Number.isSafeInteger(Number(total)))
      )
        throw new ProcoreError("INVALID_PAGINATION");
      if (total !== null && rows.length > Number(total))
        throw new ProcoreError("CHANGED_PAGINATION");
      if (!next && total !== null && rows.length === Number(total)) return rows;
      if (!next && total === null && data.length < 100) return rows;
      if (data.length === 0) throw new ProcoreError("INCOMPLETE_PAGINATION");
    }
    throw new ProcoreError("PAGE_LIMIT");
  }
  return {
    uploadFile: watch("uploadFile", async (
      companyId: string,
      projectId: string,
      file: { name: string; contentType: string; bytes: Uint8Array },
    ) => {
      const company = id(companyId),
        project = id(projectId);
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,179}$/.test(file.name) ||
        !["application/pdf", "image/jpeg", "image/png", "text/plain"].includes(
          file.contentType,
        ) ||
        !file.bytes.byteLength ||
        file.bytes.byteLength > 2097152
      )
        throw new ProcoreError("INVALID_FILE");
      const result = object(
        (
          await request(`/rest/v1.1/projects/${project}/uploads`, company, {
            response_filename: file.name,
            response_content_type: file.contentType,
            attachment_content_disposition: true,
            size: file.bytes.byteLength,
          })
        ).value,
      );
      const uuid = uploadId(result.uuid),
        url = new URL(text(result.url));
      // Procore's direct upload response authorizes this S3 destination. Never
      // forward OAuth credentials, accept redirects or contact arbitrary hosts.
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        !/^([a-z0-9.-]+\.)?s3([.-][a-z0-9-]+)?\.amazonaws\.com$/.test(
          url.hostname,
        )
      )
        throw new ProcoreError("UNSAFE_UPLOAD_DESTINATION");
      const fields = object(result.fields),
        entries = Object.entries(fields);
      if (entries.length > 40) throw new ProcoreError("INVALID_UPLOAD_FIELDS");
      const form = new FormData();
      for (const [k, v] of entries) {
        if (
          !k ||
          k.length > 150 ||
          k.toLowerCase() === "file" ||
          typeof v !== "string" ||
          v.length > 20000
        )
          throw new ProcoreError("INVALID_UPLOAD_FIELDS");
        form.append(k, v);
      }
      form.append(
        "file",
        new Blob([new Uint8Array(file.bytes)], { type: file.contentType }),
        file.name,
      );
      const controller = new AbortController(),
        timer = setTimeout(() => controller.abort(timedOut()), timeout);
      try {
        options.signal?.throwIfAborted();
        const response = await (options.fetch ?? globalThis.fetch)(url, {
          method: "POST",
          body: form,
          redirect: "error",
          signal: options.signal
            ? AbortSignal.any([controller.signal, options.signal])
            : controller.signal,
        });
        await response.body?.cancel();
        if (!response.ok)
          throw new ProcoreError(
            "UPLOAD_HTTP_" + response.status,
            "unknown",
            response.status,
          );
        return { id: uuid };
      } catch (e) {
        if (e instanceof ProcoreError) throw e;
        throw new ProcoreError("UPLOAD_UNAVAILABLE", "unknown", undefined, {
          cause: e,
        });
      } finally {
        clearTimeout(timer);
      }
    }),
    companies: watch("companies", () =>
      list("/rest/v1.0/companies", undefined, { view: "compact" }, reference)),
    projects: watch("projects", (companyId: string) =>
      list(
        "/rest/v1.1/projects",
        id(companyId),
        {
          company_id: id(companyId),
          view: "normal",
          "filters[by_status]": "Active",
        },
        project,
      )),
    users: watch("users", (companyId: string, projectId: string) =>
      list(
        `/rest/v1.0/projects/${id(projectId)}/users`,
        id(companyId),
        { view: "compact" },
        reference,
      )),
    vendors: watch("vendors", (companyId: string, projectId: string) =>
      list(
        `/rest/v1.1/projects/${id(projectId)}/vendors`,
        id(companyId),
        { view: "name" },
        reference,
      )),
    locations: watch("locations", (companyId: string, projectId: string) =>
      list(
        `/rest/v1.0/projects/${id(projectId)}/locations`,
        id(companyId),
        {},
        reference,
      )),
    costCodes: watch("costCodes", (companyId: string, projectId: string) =>
      list(
        "/rest/v1.0/cost_codes",
        id(companyId),
        { project_id: id(projectId) },
        costCode,
      )),
    purchaseOrders: watch("purchaseOrders", (companyId: string, projectId: string) =>
      list(
        "/rest/v1.0/purchase_order_contracts",
        id(companyId),
        { project_id: id(projectId), view: "compact" },
        contract,
      )),
    contracts: watch("contracts", (companyId: string, projectId: string) =>
      list(
        `/rest/v2.0/companies/${id(companyId)}/projects/${id(projectId)}/commitment_contracts`,
        id(companyId),
        { view: "default" },
        contract,
        true,
      )),
    deliveryLogs: watch("deliveryLogs", (companyId: string, projectId: string, logDate: string) =>
      list(
        `/rest/v1.0/projects/${id(projectId)}/delivery_logs`,
        id(companyId),
        { log_date: date(logDate), "filters[status]": "all" },
        log,
      )),
    deliveryLog: watch("deliveryLog", async (companyId: string, projectId: string, logId: string) =>
      log(
        (
          await request(
            `/rest/v1.0/projects/${id(projectId)}/delivery_logs/${id(logId)}`,
            id(companyId),
          )
        ).value,
      )),
    createDeliveryLog: watch("createDeliveryLog", async (
      companyId: string,
      projectId: string,
      input: DeliveryLogInput,
    ) => {
      const path = `/rest/v1.0/projects/${id(projectId)}/delivery_logs`,
        company = id(companyId),
        payload = deliveryLogPayload(input);
      const result = await request(path, company, payload);
      try {
        return log(result.value);
      } catch {
        throw new ProcoreError("INVALID_RECEIPT", "unknown");
      }
    }),
  };
}
export type ProcoreClient = ReturnType<typeof createProcoreClient>;
