export const CSHARP_QUERY = `
(file_scoped_namespace_declaration) @def.namespace
(namespace_declaration) @def.namespace
(class_declaration) @def.class
(record_declaration) @def.record
(struct_declaration) @def.struct
(interface_declaration) @def.interface
(enum_declaration) @def.enum
(method_declaration) @def.method
(constructor_declaration) @def.constructor
(using_directive) @import
(invocation_expression) @call
(if_statement) @branch
(for_statement) @branch
(foreach_statement) @branch
(while_statement) @branch
(do_statement) @branch
(switch_section) @branch
(catch_clause) @branch
(binary_expression operator: ["&&" "||"]) @branch
`;
