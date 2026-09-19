import { Stub } from "./stub";

export const SymbolIndexPage = () => <Stub title="Symbol" sub="signature, callers, impact and the L0–L3 ladder" />;
export const SymbolPage = ({ handle }: { handle: string }) => <Stub title={`Symbol ${handle}`} sub="symbol page" />;
export const FileIndexPage = () => <Stub title="Files" sub="outline beside source" />;
export const FilePage = ({ path }: { path: string }) => <Stub title={path} sub="file outline" />;
export const ModulesPage = () => <Stub title="Modules" sub="dependency structure matrix of directories" />;
export const HotspotsPage = () => <Stub title="Hotspots" sub="churn against complexity" />;
export const ContextPage = () => <Stub title="Context" sub="the packed text an agent would get for a task and budget" />;
