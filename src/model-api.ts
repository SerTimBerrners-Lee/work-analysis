export type ModelConnection = { url: string; model: string; key?: string };

export function completionUrl(address: string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new Error("Укажите полный адрес API модели.");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (local && url.protocol === "http:"))
  ) {
    throw new Error("Укажите адрес HTTPS или локальный HTTP без ключа и параметров в адресе.");
  }

  return address.trim();
}

export function codexChatUrl(address: string): string | undefined {
  const url = new URL(address);
  const suffix = /\/backend-api\/codex\/?$/;
  if (suffix.test(url.pathname)) return url.origin + url.pathname.replace(suffix, "/v1/chat/completions");
}

export class ModelHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function listModels(connection: Pick<ModelConnection, "url" | "key">): Promise<string[]> {
  const url = new URL(connection.url);
  const suffix = /\/chat\/completions\/?$/;
  if (!suffix.test(url.pathname)) return [];
  url.pathname = url.pathname.replace(suffix, "/models");
  const response = await fetch(url, {
    headers: connection.key ? { Authorization: "Bearer " + connection.key } : {},
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    const hint = response.status === 401 ? " Проверьте ключ API сервиса." : "";
    throw new ModelHttpError(response.status, "Каталог моделей вернул HTTP " + response.status + "." + hint);
  }
  const data = (await response.json()) as { data?: { id?: unknown }[] };
  if (!Array.isArray(data?.data)) return [];

  return [
    ...new Set(
      data.data
        .map((row) => row?.id)
        .filter((id): id is string => typeof id === "string" && id.trim().length > 0 && !/\p{Cc}/u.test(id)),
    ),
  ].sort();
}

export type ModelMessage = { role: "system" | "user"; content: string };

export async function complete(
  connection: ModelConnection,
  messages: ModelMessage[],
  signal: AbortSignal,
): Promise<string> {
  const send = (jsonMode: boolean): Promise<Response> =>
    fetch(connection.url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(connection.key ? { Authorization: "Bearer " + connection.key } : {}),
      },
      body: JSON.stringify({
        model: connection.model,
        ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
        messages,
      }),
    }).catch((error: unknown) => {
      if (signal.aborted) {
        if (signal.reason?.name === "TimeoutError")
          throw new Error("Сервис модели не ответил вовремя. Повторите запрос.");
        throw error;
      }
      throw new Error("Не удалось подключиться к сервису модели. Проверьте адрес и соединение.");
    });

  let response = await send(true);
  if ([400, 422].includes(response.status) && /response_format|json_object|json mode/i.test(await response.text()))
    response = await send(false);
  if (response.status === 405) {
    const chatUrl = codexChatUrl(connection.url);
    if (chatUrl)
      throw new ModelHttpError(405, "HTTP 405. Указан базовый адрес Codex CLI. Для codex-lb введите " + chatUrl);

    throw new ModelHttpError(
      405,
      "HTTP 405. Этот адрес не принимает POST. Укажите полный адрес для запросов Chat Completions.",
    );
  }
  if (response.status === 401 && !connection.key)
    throw new ModelHttpError(401, "HTTP 401. Сервис требует ключ API. Введите его в мастере подключения.");
  if (!response.ok)
    throw new ModelHttpError(
      response.status,
      "Сервис модели вернул HTTP " +
        response.status +
        ([401, 403].includes(response.status)
          ? ". Проверьте ключ и доступ к модели."
          : response.status === 404
            ? ". Проверьте адрес и имя модели."
            : "."),
    );
  const data = (await response.json().catch(() => {
    throw new Error("Сервис модели вернул ответ в неподдерживаемом формате. Проверьте адрес API.");
  })) as { choices?: { message?: { content?: string } }[] } | null;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) throw new Error("Сервис модели вернул пустой ответ.");
  return content;
}

export async function checkModel(connection: ModelConnection): Promise<void> {
  const result = await complete(
    connection,
    [{ role: "user", content: 'Проверка подключения. Верни только JSON {"connected":true}.' }],
    AbortSignal.timeout(45_000),
  );
  let valid = false;
  try {
    valid = JSON.parse(result)?.connected === true;
  } catch {
    /* The endpoint must support JSON answers. */
  }
  if (!valid) throw new Error("Модель ответила, но не вернула проверочный JSON.");
}
