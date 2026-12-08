// Texto que OMI Flow muestra en la terminal y no escribió OMI: el título y el cuerpo de un issue, la salida de un gate o el
// nombre de un archivo. Sin controles ni marcas bidi, que reescriben la pantalla o falsean un diálogo; quedan los saltos de
// línea y los tabs. Ej.: "a\x1b[2Jb" → "ab".
export const terminalSafe = (value: string): string => value.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
