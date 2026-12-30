type Schema = {
  $defs?: Record<string, Schema>;
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  $ref?: string;
};

/** Factor identical envelope checks in the browser build only. In draft 2020-12
 * a $ref and its siblings must both pass. The shared schema still checks every
 * required key and rejects extra keys. Each branch checks its own operation
 * and payload together, in the original oneOf order. */
export function shareMacroEnvelopeSchemas(input: Schema): Schema {
  const schema = structuredClone(input);
  const headers = new Map<string, string>();
  const defs = schema.$defs;
  if (!defs) return schema;
  for (const [name, envelope] of Object.entries(defs)) {
    const payload = name.startsWith('request_') ? 'body' : name.startsWith('response_') ? 'result' : undefined;
    if (!payload || envelope.type !== 'object' || envelope.additionalProperties !== false
      || !envelope.required?.includes('operation') || !envelope.required.includes(payload)
      || !envelope.properties?.operation || !envelope.properties[payload]
      || Object.keys(envelope).some(key => !['type', 'required', 'properties', 'additionalProperties'].includes(key))) continue;

    const { properties } = envelope;
    const header = { ...envelope, properties: { ...properties, operation: {}, [payload]: {} } };
    const key = JSON.stringify(header);
    let ref = headers.get(key);
    if (!ref) {
      const id = `sharedEnvelope${headers.size}`;
      if (Object.hasOwn(defs, id)) throw new Error(`Reserved browser schema name: ${id}`);
      defs[id] = header;
      ref = `#/$defs/${id}`;
      headers.set(key, ref);
    }
    defs[name] = { $ref: ref, type: 'object', properties: { operation: properties.operation, [payload]: properties[payload] } };
  }
  return schema;
}
