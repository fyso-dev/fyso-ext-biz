// Pill tones of the states Biz reports (panel.css pill-* classes; the host themes them).
export const TONE:Record<string,string> = {saludable:"pill-ok", en_rango:"pill-ok", cumplido:"pill-ok", activo:"pill-accent", en_riesgo:"pill-warn", fuera_de_rango:"pill-down", dato_vencido:"pill-warn", sin_datos:"pill-unk", archivado:"pill-unk"};
export const LEVER_TONE:Record<string,string> = {propuesta:"pill-unk", aprobada:"pill-ok", reforzada:"pill-accent", cortada:"pill-down", descartada:"pill-unk"};
export const REQUEST_TONE:Record<string,string> = {running:"pill-accent", in_progress:"pill-accent", blocked:"pill-warn", awaiting_feedback:"pill-warn", failed:"pill-down", done:"pill-ok", completed:"pill-ok", queued:"pill-unk", pending:"pill-unk", pendiente:"pill-unk", draft:"pill-unk"};
// A request that is no longer open.
export const CLOSED_REQUEST = new Set(["done", "completed", "failed", "cancelled", "canceled", "cancelada", "closed", "released"]);
