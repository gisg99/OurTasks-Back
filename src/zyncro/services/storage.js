/**
 * StorageService de adjuntos (sección 0): aísla al dominio del SDK de S3.
 *
 *   upload({ key, body, contentType })  → sube en streaming (lib-storage)
 *   signedUrl(key, { filename, inline, contentType }) → GET prefirmado 5 min
 *   remove(key)                         → DeleteObject
 *
 * KiwiTasks usa Supabase Storage por su protocolo compatible con S3:
 * ZYNCRO_S3_ENDPOINT, _REGION, _BUCKET, _ACCESS_KEY_ID y _SECRET_ACCESS_KEY.
 * Sin ZYNCRO_S3_ENDPOINT apunta a S3 de AWS (credenciales: las mismas
 * variables o, si faltan, la cadena por defecto del SDK).
 *
 * ZYNCRO_STORAGE=memory usa un almacén en memoria (tests; nunca en producción).
 */

const SIGNED_URL_TTL = 5 * 60; // RF-ATT-04

function config() {
  return {
    bucket: process.env.ZYNCRO_S3_BUCKET || process.env.S3_BUCKET || '',
    region: process.env.ZYNCRO_S3_REGION || process.env.AWS_REGION || process.env.S3_REGION || 'us-east-1',
    endpoint: process.env.ZYNCRO_S3_ENDPOINT || '',
    accessKeyId: process.env.ZYNCRO_S3_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.ZYNCRO_S3_SECRET_ACCESS_KEY || '',
    prefix: (process.env.ZYNCRO_S3_PREFIX || 'zyncro/').replace(/^\/+/, '').replace(/\/?$/, '/'),
  };
}

function contentDisposition(filename, inline) {
  // RFC 6266: nombre ASCII de respaldo + nombre UTF-8 completo.
  const ascii = String(filename).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

function clientOptions() {
  const { region, endpoint, accessKeyId, secretAccessKey } = config();
  const options = { region };
  if (accessKeyId && secretAccessKey) options.credentials = { accessKeyId, secretAccessKey };
  if (endpoint) {
    options.endpoint = endpoint;
    // El bucket va en la ruta, no como subdominio.
    options.forcePathStyle = true;
    // Los checksums CRC que el SDK agrega por defecto son propios de AWS; otros
    // proveedores no garantizan soportarlos.
    options.requestChecksumCalculation = 'WHEN_REQUIRED';
    options.responseChecksumValidation = 'WHEN_REQUIRED';
  }
  return options;
}

function s3Storage() {
  const { S3Client, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
  const { Upload } = require('@aws-sdk/lib-storage');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  let client;
  const s3 = () => {
    client ||= new S3Client(clientOptions());
    return client;
  };

  return {
    kind: 's3',
    isConfigured: () => {
      const { bucket, endpoint, accessKeyId, secretAccessKey } = config();
      // Con endpoint propio no hay rol de instancia: las llaves son obligatorias.
      return Boolean(bucket && (!endpoint || (accessKeyId && secretAccessKey)));
    },
    prefix: () => config().prefix,
    async upload({ key, body, contentType }) {
      const upload = new Upload({
        client: s3(),
        params: { Bucket: config().bucket, Key: key, Body: body, ContentType: contentType },
        queueSize: 2,
        partSize: 5 * 1024 * 1024,
        leavePartsOnError: false,
      });
      await upload.done();
    },
    signedUrl(key, { filename, inline, contentType }) {
      return getSignedUrl(
        s3(),
        new GetObjectCommand({
          Bucket: config().bucket,
          Key: key,
          ResponseContentDisposition: contentDisposition(filename, inline),
          ResponseContentType: contentType,
        }),
        { expiresIn: SIGNED_URL_TTL },
      );
    },
    async remove(key) {
      await s3().send(new DeleteObjectCommand({ Bucket: config().bucket, Key: key }));
    },
  };
}

function memoryStorage() {
  const objects = new Map();
  return {
    kind: 'memory',
    objects,
    failNextRemove: false,
    isConfigured: () => true,
    prefix: () => 'zyncro/',
    async upload({ key, body, contentType }) {
      const chunks = [];
      for await (const chunk of body) chunks.push(chunk);
      objects.set(key, { data: Buffer.concat(chunks), contentType });
    },
    async signedUrl(key, { filename, inline }) {
      // dev-server.js sirve estos objetos en ZYNCRO_MEMORY_STORAGE_BASE para probar en el navegador.
      const base = process.env.ZYNCRO_MEMORY_STORAGE_BASE || 'https://memory.local';
      return `${base}/${encodeURIComponent(key)}?disposition=${encodeURIComponent(contentDisposition(filename, inline))}`;
    },
    async remove(key) {
      if (this.failNextRemove) {
        this.failNextRemove = false;
        throw new Error('fallo simulado de S3');
      }
      objects.delete(key);
    },
  };
}

let instance;
function storage() {
  instance ||= process.env.ZYNCRO_STORAGE === 'memory' ? memoryStorage() : s3Storage();
  return instance;
}

module.exports = { storage, contentDisposition, SIGNED_URL_TTL };
