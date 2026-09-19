export const JAVA_QUERY = `
(class_declaration) @def.class
(record_declaration) @def.record
(interface_declaration) @def.interface
(enum_declaration) @def.enum
(annotation_type_declaration) @def.interface
(method_declaration) @def.method
(constructor_declaration) @def.constructor
(import_declaration) @import
(method_invocation) @call
(object_creation_expression) @construct
(if_statement) @branch
(for_statement) @branch
(enhanced_for_statement) @branch
(while_statement) @branch
(do_statement) @branch
(switch_rule) @branch
(catch_clause) @branch
(binary_expression operator: ["&&" "||"]) @branch
`;
