// Minimal JSON Schema (2020-12 subset) validator used by the tests to check
// published manifests against systems/manifest.schema.json without adding
// third-party dependencies. Supports exactly the keywords used by the schema.

function isPlainObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function typeMatches(value, type) {
	switch (type) {
		case 'object': return isPlainObject(value);
		case 'array': return Array.isArray(value);
		case 'string': return typeof value === 'string';
		case 'integer': return Number.isInteger(value);
		case 'number': return typeof value === 'number' && Number.isFinite(value);
		case 'boolean': return typeof value === 'boolean';
		case 'null': return value === null;
		default: throw new Error(`Unsupported JSON Schema type: ${type}`);
	}
}

function deepEqual(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}

function check(schema, value, path, errors) {
	if (schema === true) return;
	if (schema === false) {
		errors.push(`${path}: schema is false`);
		return;
	}
	if (!isPlainObject(schema)) throw new Error(`Invalid schema node at ${path}`);

	if (schema.type !== undefined) {
		const types = Array.isArray(schema.type) ? schema.type : [schema.type];
		if (!types.some((type) => typeMatches(value, type))) {
			errors.push(`${path}: expected ${types.join('|')}`);
			return;
		}
	}
	if ('const' in schema && !deepEqual(value, schema.const)) {
		errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
	}
	if (Array.isArray(schema.enum) && !schema.enum.some((entry) => deepEqual(value, entry))) {
		errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
	}

	if (typeof value === 'string') {
		if (typeof schema.minLength === 'number' && [...value].length < schema.minLength) {
			errors.push(`${path}: shorter than ${schema.minLength}`);
		}
		if (typeof schema.maxLength === 'number' && [...value].length > schema.maxLength) {
			errors.push(`${path}: longer than ${schema.maxLength}`);
		}
		if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) {
			errors.push(`${path}: does not match /${schema.pattern}/`);
		}
	}

	if (typeof value === 'number') {
		if (typeof schema.minimum === 'number' && value < schema.minimum) {
			errors.push(`${path}: below minimum ${schema.minimum}`);
		}
		if (typeof schema.maximum === 'number' && value > schema.maximum) {
			errors.push(`${path}: above maximum ${schema.maximum}`);
		}
	}

	if (Array.isArray(value)) {
		if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
			errors.push(`${path}: fewer than ${schema.minItems} items`);
		}
		if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
			errors.push(`${path}: more than ${schema.maxItems} items`);
		}
		if (schema.items !== undefined) {
			value.forEach((item, index) => check(schema.items, item, `${path}[${index}]`, errors));
		}
	}

	if (isPlainObject(value)) {
		if (Array.isArray(schema.required)) {
			for (const key of schema.required) {
				if (!(key in value)) errors.push(`${path}: missing required property "${key}"`);
			}
		}
		const properties = isPlainObject(schema.properties) ? schema.properties : {};
		if (schema.additionalProperties === false) {
			for (const key of Object.keys(value)) {
				if (!(key in properties)) errors.push(`${path}: unknown property "${key}"`);
			}
		}
		for (const [key, propertySchema] of Object.entries(properties)) {
			if (key in value) check(propertySchema, value[key], `${path}.${key}`, errors);
		}
	}

	if (Array.isArray(schema.allOf)) {
		schema.allOf.forEach((subschema, index) => check(subschema, value, `${path}<allOf[${index}]>`, errors));
	}
	if (schema.if !== undefined) {
		const tries = [];
		check(schema.if, value, path, tries);
		if (tries.length === 0 && schema.then !== undefined) {
			check(schema.then, value, path, errors);
		} else if (tries.length > 0 && schema.else !== undefined) {
			check(schema.else, value, path, errors);
		}
	}
	if (schema.not !== undefined) {
		const tries = [];
		check(schema.not, value, path, tries);
		if (tries.length === 0) errors.push(`${path}: matched forbidden schema (not)`);
	}
	if (Array.isArray(schema.anyOf)) {
		let matched = false;
		const branchErrors = [];
		for (const subschema of schema.anyOf) {
			const tries = [];
			check(subschema, value, path, tries);
			if (tries.length === 0) matched = true;
			else branchErrors.push(...tries);
		}
		if (!matched) errors.push(`${path}: did not match anyOf (${branchErrors.join('; ')})`);
	}
}

export function validateJsonSchema(schema, value) {
	const errors = [];
	check(schema, value, '$', errors);
	return { valid: errors.length === 0, errors };
}
