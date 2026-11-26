export interface TextPart {
  text: string;
  /** The text was between backticks, so it is a command or a name, and is shown as code. */
  code: boolean;
}

/** Splits a message at its backticks, so that what is between them can be shown as code. Nothing is lost: joining the parts gives the text without the backticks. */
export function codeParts(message: string): TextPart[] {
  const parts: TextPart[] = [];
  message.split("`").forEach((text, i) => {
    if (text !== "") parts.push({ text, code: i % 2 === 1 });
  });
  return parts;
}
