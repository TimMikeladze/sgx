import { JAVASCRIPT_CORE, JSX_PATTERNS } from "./javascript.ts";

/** TypeScript adds interfaces, type aliases, enums, namespaces, signatures and type references. */
const TYPESCRIPT_ONLY = `
(function_signature) @def.function
(abstract_class_declaration) @def.class
(interface_declaration) @def.interface
(type_alias_declaration) @def.type
(enum_declaration) @def.enum
(internal_module) @def.namespace
(method_signature) @def.method
(abstract_method_signature) @def.method
(public_field_definition) @def.field
(type_identifier) @typeref
`;

// The base pattern would fail to compile against the TS grammar for field_definition.
const TS_CORE = JAVASCRIPT_CORE.replace("(field_definition) @def.field\n", "");

export const TYPESCRIPT_QUERY = TS_CORE + TYPESCRIPT_ONLY;
export const TSX_QUERY = TYPESCRIPT_QUERY + JSX_PATTERNS;
