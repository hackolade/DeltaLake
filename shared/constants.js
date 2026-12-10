// https://docs.databricks.com/api/azure/workspace/commandexecution/commandstatus#status
const COMMAND_EXECUTION_STATUS = {
	QUEUED: 'Queued',
	RUNNING: 'Running',
	CANCELLED: 'Cancelled',
	CANCELLING: 'Cancelling',
	ERROR: 'Error',
	FINISHED: 'Finished',
};

const REQUEST_TIMEOUT_MESSAGE =
	'Request timeout exceeded, please try again or increase query request timeout in Tools > Options > Reverse-Engineering';

const QUEUED_COMMAND_TIMEOUT_MESSAGE =
	'The cluster did not start the command in time, please check that the cluster is running and not overloaded, then try again';

/** How many columns to pull nullable/index metadata per Python command (avoids “Results too large”). */
const FIELD_METADATA_COLUMN_BATCH_SIZE = 12;

/** How many tables to read field metadata for per Python command, so that each command stays within the query timeout. */
const FIELD_METADATA_TABLE_GROUP_SIZE = 100;

/** Truncate long strings in Spark field metadata when serializing indexes (per batch). */
const FIELD_METADATA_STRING_MAX = 4000;

const SPARK_LANGUAGE = {
	python: 'python',
	sql: 'sql',
};

const RE_WARNING_CODE = {
	ENTITY_DDL_ERROR: 'ENTITY_DDL_ERROR',
	TABLE_METADATA_ERROR: 'TABLE_METADATA_ERROR',
	VIEW_SCHEMA_ERROR: 'VIEW_SCHEMA_ERROR',
	UNITY_TAGS_ERROR: 'UNITY_TAGS_ERROR',
};

module.exports = {
	COMMAND_EXECUTION_STATUS,
	REQUEST_TIMEOUT_MESSAGE,
	QUEUED_COMMAND_TIMEOUT_MESSAGE,
	FIELD_METADATA_COLUMN_BATCH_SIZE,
	FIELD_METADATA_TABLE_GROUP_SIZE,
	FIELD_METADATA_STRING_MAX,
	SPARK_LANGUAGE,
	RE_WARNING_CODE,
};
