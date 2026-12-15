import { invoke } from "@tauri-apps/api/core";
import type { HttpResponseData, HttpSendPayload } from "./types";

export const httpApi = {
  loadStore: () => invoke<unknown | null>("load_http_store"),
  saveStore: (store: unknown) => invoke<void>("save_http_store", { store }),
  send: (req: HttpSendPayload) => invoke<HttpResponseData>("http_send", { req }),
  readTextFile: (path: string) => invoke<string>("read_text_file", { path }),
};
