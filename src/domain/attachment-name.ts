const TYPES = { png: "image/png", jpg: "image/jpeg" } as const;

export type AttachmentType = (typeof TYPES)[keyof typeof TYPES];

/** The name an image goes by on every computer it is sent to: its own id, and the kind its first bytes say it is. */
export function attachmentNameFor(id: string, source: string): string {
  return `${id}.${source.replace(/^data:[^,]*,/, "").startsWith("/9j/") ? "jpg" : "png"}`;
}

/** The kind of image a kept attachment's name says it is, or null for a name this app never gives one. */
export function attachmentType(name: string): AttachmentType | null {
  const extension = /^[A-Za-z0-9-]+\.(png|jpg)$/.exec(name)?.[1];
  return extension ? TYPES[extension as keyof typeof TYPES] : null;
}
