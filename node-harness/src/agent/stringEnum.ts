import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type TUnsafe } from "typebox";

/**
 * TypeBox-typed wrapper around pi-ai's StringEnum.
 *
 * Since pi-ai 1.5.0, StringEnum returns a pi-schema Schema<T> rather than a
 * TypeBox TUnsafe<T>, while pi-coding-agent's ToolDefinition still infers
 * execute() params via TypeBox's Static<TParams>. Wrapping in Type.Unsafe keeps
 * the exact `{ type: "string", enum: [...] }` JSON Schema at runtime while
 * preserving literal-union static types.
 */
export function stringEnum<T extends readonly string[]>(
  values: T,
  options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
  return Type.Unsafe<T[number]>(StringEnum(values, options));
}
