const {
	replaceSpaceWithUnderscore,
	getName,
	getTypeDescriptor,
	commentDeactivatedStatements,
	encodeStringLiteral,
	wrapInBrackets,
	isSupportUnityCatalog,
	isSupportNotNullConstraints,
	getDBVersionNumber,
} = require('../utils/general');
const { getCheckConstraint } = require('./constrainthelper');
const { prepareName } = require('../../shared/general');

const getCollationStatement = ({ type, collation }) => {
	// arrays and maps already have the collation of their elements inside the type
	const isCollationInType = type?.includes(' COLLATE ');

	return collation && !isCollationInType ? ` COLLATE ${collation}` : '';
};

const getStructChild = ({ name, type, comment, collation }) =>
	`${prepareName(name)}: ${type}${getCollationStatement({ type, collation })}` +
	(comment ? ` COMMENT '${encodeStringLiteral(comment)}'` : '');

const getStructChildProperties = (getTypeByProperty, definitions) => property => {
	const childProperties = Object.keys(property.properties || {});
	const activatedProps = [];
	const deactivatedProps = [];

	if (childProperties.length) {
		childProperties.forEach(propertyName => {
			const childProperty = property.properties[propertyName];
			const name = getName(childProperty) || propertyName;
			const isActivated = childProperty.isActivated !== false;
			const structChild = getStructChild({
				name,
				type: getTypeByProperty(childProperty),
				comment: getDescription(definitions, childProperty),
				collation: childProperty.collation,
			});
			if (isActivated) {
				activatedProps.push(structChild);
			} else {
				deactivatedProps.push(structChild);
			}
		});
	}

	if (Array.isArray(property.oneOf)) {
		const unions = getUnionFromOneOf(getTypeByProperty)(property);
		activatedProps.push(...Object.keys(unions).map(name => getStructChild({ name, type: unions[name] })));
	}

	if (Array.isArray(property.allOf)) {
		const unions = getUnionFromAllOf(getTypeByProperty)(property);
		activatedProps.push(...Object.keys(unions).map(name => getStructChild({ name, type: unions[name] })));
	}

	if (!activatedProps.length) {
		activatedProps.push('new_column: string');
	}

	return { activatedProps, deactivatedProps };
};

const getStruct = (getTypeByProperty, definitions) => property => {
	const getStructStatement = propertiesString => `struct<${propertiesString}>`;

	const { activatedProps, deactivatedProps } = getStructChildProperties(getTypeByProperty, definitions)(property);
	if (deactivatedProps.length === 0) {
		return getStructStatement(activatedProps.join(', '));
	} else if (activatedProps.length === 0) {
		return getStructStatement(`/* ${activatedProps.join(', ')} */`);
	}
	return getStructStatement(`${activatedProps.join(', ')} /*, ${deactivatedProps.join(', ')}*/`);
};

const getChildBySubtype = (parentType, subtype) => {
	const childValueType = ((getTypeDescriptor(parentType).subtypes || {})[subtype] || {}).childValueType || 'text';

	return getPropertyByType(childValueType);
};

const getPropertyByType = type => {
	const childTypeDescriptor = getTypeDescriptor(type);

	return {
		type,
		...(childTypeDescriptor.defaultValues || {}),
	};
};

const getArray = getTypeByProperty => property => {
	let type;

	if (Array.isArray(property.items)) {
		type = getTypeByProperty(property.items[0]);
	} else if (property.items) {
		type = getTypeByProperty(property.items);
	} else if (Array.isArray(property.oneOf)) {
		const unions = getUnionFromOneOf(getTypeByProperty)(property);
		const name = Object.keys(unions)[0];
		type = unions[name];
	} else if (Array.isArray(property.allOf)) {
		const unions = getUnionFromAllOf(getTypeByProperty)(property);
		const name = Object.keys(unions)[0];
		type = unions[name];
	}

	if (!type) {
		type = getTypeByProperty(getChildBySubtype('array', property.subtype));
	}

	const collation = property.collation ? ` COLLATE ${property.collation}` : '';
	return `array<${type}${collation}>`;
};

const getMapKey = property => {
	if (['char', 'varchar'].indexOf(property.keySubtype) !== -1) {
		return property.keySubtype + '(255)';
	} else if (property.keySubtype) {
		return property.keySubtype;
	} else if (property.keyType === 'numeric') {
		return 'int';
	} else {
		return 'string';
	}
};

const getMap = getTypeByProperty => property => {
	const key = getMapKey(property);
	const childNames = Object.keys(property.properties || {});
	let type;

	if (childNames.length) {
		type = getTypeByProperty(property.properties[childNames[0]]);
	} else if (Array.isArray(property.oneOf)) {
		const unions = getUnionFromOneOf(getTypeByProperty)(property);
		type = unions[Object.keys(unions)[0]];
	} else if (Array.isArray(property.allOf)) {
		const unions = getUnionFromAllOf(getTypeByProperty)(property);
		type = unions[Object.keys(unions)[0]];
	}

	if (!type) {
		type = getTypeByProperty(getChildBySubtype('map', property.subtype));
	}

	const collation = property.collation ? ` COLLATE ${property.collation}` : '';

	return `map<${key}, ${type}${collation}>`;
};

const getText = property => {
	const mode = property.mode;

	if (['char', 'varchar'].indexOf(mode) === -1) {
		return 'string';
	} else if (property.maxLength) {
		return mode + `(${property.maxLength})`;
	} else {
		return mode + `(${255})`;
	}
};

const getNumeric = property => {
	const mode = property.mode;

	if (mode !== 'decimal') {
		return mode;
	} else if (property.precision || property.scale) {
		return mode + `(${property.precision || 9}, ${property.scale || 0})`;
	} else {
		return mode;
	}
};

const getTimestamp = (property, dbVersion) => {
	const type = property.type;
	const mode = property.mode;

	return getDBVersionNumber(dbVersion) >= 13 ? mode || type : type;
};

const getJsonType = getTypeByProperty => property => {
	if (!property.physicalType) {
		return 'string';
	}

	return getTypeByProperty({ ...property, type: property.physicalType });
};

const getUnionTypeFromMultiple = getTypeByProperty => property => {
	const types = property.type.map(type => {
		const dataType = type === 'number' ? 'numeric' : type;

		return getTypeByProperty(getPropertyByType(dataType));
	});

	return `uniontype<${types.join(',')}>`;
};

const getUnionFromOneOf = getTypeByProperty => property => {
	const types = property.oneOf.reduce((types, item) => {
		return Object.keys(item.properties || {}).reduce((types, itemName) => {
			const itemProperty = item.properties[itemName];
			const name = getName(itemProperty) || itemName;
			const propertyType = getTypeByProperty(itemProperty);

			if (!Array.isArray(types[name])) {
				types[name] = [];
			}

			types[name].push(propertyType);

			return types;
		}, types);
	}, {});

	return Object.keys(types).reduce((result, propertyName) => {
		result[propertyName] = `uniontype<${(types[propertyName] || []).join(', ')}>`;

		return result;
	}, {});
};

const getUnionFromAllOf = getTypeByProperty => property => {
	return property.allOf.reduce((types, subschema) => {
		if (!Array.isArray(subschema.oneOf)) {
			return types;
		}

		return { ...types, ...getUnionFromOneOf(getTypeByProperty)(subschema) };
	}, {});
};

const getDefinitionByReference = (definitions, reference) => {
	const definitionNamePath = reference.$ref.split('/');
	const definitionName = definitionNamePath[definitionNamePath.length - 1];
	let source = {};

	switch (definitionNamePath[0]) {
		case '#':
			source = definitions[0] || {};
			break;
		case '#model':
			source = definitions[1] || {};
			break;
		case '#external':
			source = definitions[2] || {};
			break;
	}

	const definitionsProperties = source.properties || {};

	if (definitionsProperties[definitionName]) {
		return definitionsProperties[definitionName];
	}

	const allDefinitions = definitions.reduce(
		(result, { properties }) => ({
			...result,
			...(properties || {}),
		}),
		{},
	);

	return allDefinitions[definitionName] || definitionName;
};

const getTypeByProperty =
	(definitions = [], dbVersion) =>
	property => {
		if (Array.isArray(property.type)) {
			return getUnionTypeFromMultiple(getTypeByProperty(definitions, dbVersion))(property);
		}

		if (property.$ref) {
			property = getDefinitionByReference(definitions, property);
		}

		switch (property.type) {
			case 'jsonObject':
			case 'jsonArray':
				return getJsonType(getTypeByProperty(definitions, dbVersion))(property);
			case 'text':
				return getText(property);
			case 'numeric':
				return getNumeric(property);
			case 'bool':
				return 'boolean';
			case 'interval':
				return 'string';
			case 'struct':
				return getStruct(getTypeByProperty(definitions, dbVersion), definitions)(property);
			case 'array':
				return getArray(getTypeByProperty(definitions, dbVersion))(property);
			case 'map':
				return getMap(getTypeByProperty(definitions, dbVersion))(property);
			case 'timestamp':
				return getTimestamp(property, dbVersion);
			case undefined:
				return 'string';
			default:
				return property.type;
		}
	};

const getColumn = ({
	name,
	type,
	comment,
	constraints,
	isActivated,
	generatedExpression,
	maskingFunction,
	collation,
}) => ({
	[name]: { type, comment, constraints, isActivated, generatedExpression, maskingFunction, collation },
});

const getGeneratedExpression = (expressionData, defaultValue = '') => {
	if (defaultValue?.toString()?.trim()) {
		return ` DEFAULT ${defaultValue}`;
	}

	if (!expressionData || !expressionData.generatedType) {
		return '';
	}

	const generatedType = {
		always: 'ALWAYS',
		'by default': 'BY DEFAULT',
	}[expressionData.generatedType];

	if (expressionData.asIdentity) {
		const startNum = expressionData.identity?.start_num;
		const stepNum = expressionData.identity?.step_num;
		let statement = ` GENERATED ${generatedType} AS IDENTITY`;
		const hasAutoincrementOptions = startNum || stepNum;

		if (hasAutoincrementOptions) {
			statement += ' ( ';
			statement += startNum ? `START WITH ${startNum} ` : '';
			statement += stepNum ? `INCREMENT BY ${stepNum}` : '';
			statement += ' )';
		}

		return statement;
	}

	if (!expressionData.expression || !expressionData.expression.trim() || generatedType === 'BY DEFAULT') {
		return '';
	}

	return ` GENERATED ${generatedType} AS ${wrapInBrackets(expressionData.expression)}`;
};

const getColumns = (jsonSchema, definitions, dbVersion) => {
	const arePkFkColumnConstraintsAvailable = isSupportUnityCatalog(dbVersion);
	const areNotNullConstraintsAvailable = isSupportNotNullConstraints(dbVersion);

	const deactivatedColumnNames = new Set();
	let columns = Object.keys(jsonSchema.properties || {}).reduce((hash, columnName) => {
		const property = jsonSchema.properties[columnName];
		const isRequired = (jsonSchema.required || []).includes(columnName);
		const name = getName(property) || columnName;
		if (!property.isActivated) {
			deactivatedColumnNames.add(name);
		}

		const isPrimaryKey = property.primaryKey && !property.compositePrimaryKey && !property.primaryKeyOptions;

		return {
			...hash,
			...getColumn({
				name: prepareName(name),
				type: getTypeByProperty(definitions, dbVersion)(property),
				comment: getDescription(definitions, property),
				constraints: {
					unique: property.unique,
					...(property.check && getCheckConstraint(property)),
					...(areNotNullConstraintsAvailable && { notNull: isRequired }),
					...(arePkFkColumnConstraintsAvailable && { primaryKey: isPrimaryKey }),
				},
				isActivated: property.isActivated,
				generatedExpression: getGeneratedExpression(property.generatedDefaultValue, property.default),
				maskingFunction: property.maskingFunction,
				collation: property.collation,
			}),
		};
	}, {});

	if (Array.isArray(jsonSchema.oneOf)) {
		const unions = getUnionFromOneOf(getTypeByProperty(definitions, dbVersion))(jsonSchema);

		columns = Object.keys(unions).reduce(
			(hash, typeName) => ({ ...hash, ...getColumn({ name: prepareName(typeName), type: unions[typeName] }) }),
			columns,
		);
	}

	if (Array.isArray(jsonSchema.allOf)) {
		const unions = getUnionFromAllOf(getTypeByProperty(definitions, dbVersion))(jsonSchema);

		columns = Object.keys(unions).reduce(
			(hash, typeName) => ({ ...hash, ...getColumn({ name: prepareName(typeName), type: unions[typeName] }) }),
			columns,
		);
	}

	return { columns, deactivatedColumnNames };
};

const getColumnStatement = ({
	name,
	type,
	comment,
	constraints,
	isActivated,
	isParentActivated,
	generatedExpression,
	maskingFunction,
	collation,
}) => {
	const commentStatement = comment ? ` COMMENT '${encodeStringLiteral(comment)}'` : '';
	const constraintsStatement = constraints ? getColumnConstraintsStatement(constraints) : '';
	const isColumnActivated = isParentActivated ? isActivated : true;
	const maskingStatement = maskingFunction ? ` MASK ${maskingFunction}` : '';
	const collationStatement = getCollationStatement({ type, collation });

	return commentDeactivatedStatements(
		`${replaceSpaceWithUnderscore(name)} ${type}${collationStatement}${generatedExpression}${maskingStatement}${constraintsStatement}${commentStatement}`,
		isColumnActivated,
	);
};

const isCommentedStatement = (statement = '') => statement.startsWith('--');

const getColumnsStatement = (columns, isParentActivated) => {
	const columnStatements = Object.keys(columns).map(name => {
		return getColumnStatement({ ...columns[name], name, isParentActivated });
	});

	const lastColumnStatement = columnStatements[columnStatements.length - 1];
	const allDeactivated = columnStatements.every(isCommentedStatement);
	if (allDeactivated || !isCommentedStatement(lastColumnStatement)) {
		return columnStatements.join(',\n');
	}

	const lastActiveStatement = columnStatements.findLastIndex(statement => !isCommentedStatement(statement));
	return columnStatements
		.map((statement, index) => {
			if (index === lastActiveStatement) {
				return `${statement} -- ,\n`;
			}
			return `${statement},\n`;
		})
		.join('');
};

const getColumnsString = columns => columns.join(', ');

const getColumnConstraintsStatement = ({ notNull, primaryKey }) => {
	const constraints = [notNull ? 'NOT NULL' : '', primaryKey ? 'PRIMARY KEY' : ''].filter(Boolean);
	const constraintsStatement = constraints.join(' ');

	return constraintsStatement ? ` ${constraintsStatement}` : '';
};

const getDescription = (definitions, property) => {
	if (!property.$ref) {
		return property.description;
	}

	const definitionDescription = getDefinitionByReference(definitions, property)?.description;

	return property.refDescription || property.description || definitionDescription;
};

module.exports = {
	getColumns,
	getColumnsStatement,
	getColumnStatement,
	getColumnsString,
	getTypeByProperty,
};
