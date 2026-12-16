/** Same URL shape as the public site's src/lib/cfImage.ts. Only these widths may be used: every distinct width is a billable transformation. */
export const IMG_HOST = 'https://img.curtiskline.com';
export type ImgWidth = 400 | 800 | 1200 | 2400;

export function cfImage(key: string, width: ImgWidth, quality = 82): string {
  const params = [`width=${width}`, `quality=${quality}`, 'fit=scale-down', 'format=auto', 'onerror=redirect'].join(',');
  return `${IMG_HOST}/cdn-cgi/image/${params}/${key.replace(/^\/+/, '')}`;
}
