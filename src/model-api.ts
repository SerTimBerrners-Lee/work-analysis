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
    const url = new URL(connection.url);
    const codexBase = /\/backend-api\/codex\/?$/;
    if (codexBase.test(url.pathname)) {
      const chatUrl = url.origin + url.pathname.replace(codexBase, "/v1/chat/completions");
      throw new Error("HTTP 405. Указан базовый адрес Codex CLI. Для codex-lb введите " + chatUrl);
    }

    throw new Error("HTTP 405. Этот адрес не принимает POST. Укажите полный адрес для запросов Chat Completions.");
  }
  if (response.status === 401 && !connection.key)
    throw new Error("HTTP 401. Сервис требует ключ API. Введите его в мастере подключения.");
  if (!response.ok)
    throw new Error(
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
