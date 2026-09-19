export const RUBY_QUERY = `
(module) @def.module
(class) @def.class
(method) @def.method
(singleton_method) @def.method
(call) @call
(if) @branch
(unless) @branch
(case) @branch
(while) @branch
(until) @branch
(for) @branch
(rescue) @branch
(binary operator: ["&&" "||" "and" "or"]) @branch
`;
