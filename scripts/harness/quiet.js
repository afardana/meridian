// Imported right after envcrypt.js and before anything that logs: logger.js reads LOG_LEVEL once, and a replay
// must not add lines to the running bot's log file.
process.env.LOG_LEVEL = "error";
