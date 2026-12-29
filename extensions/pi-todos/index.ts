import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTodos } from "./todos.ts";
export default function (pi: ExtensionAPI) { registerTodos(pi); }
