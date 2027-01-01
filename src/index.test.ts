import cron from 'node-cron';
// Import the function that is supposed to be scheduled
import { deleteInactiveAccounts } from './jobs/accountCleanupJob';

// Startup and migration checks should never require live Google credentials.
jest.mock('./config/passport', () => jest.requireActual('passport'));
jest.mock('./jobs/mediaCleanup', () => ({ startMediaCleanup: jest.fn() }));

// Mock node-cron
jest.mock('node-cron', () => ({
  __esModule: true,
  default: {
    schedule: jest.fn(),
  },
}));

// Mock the job function itself, as we're testing scheduling, not execution
jest.mock('./jobs/accountCleanupJob', () => ({
  deleteInactiveAccounts: jest.fn(),
}));

// Mock pg Pool to avoid real database connections during tests
const mockPrepare = jest.fn().mockResolvedValue({ rows: [], rowCount: 0 });
const mockEnd = jest.fn().mockResolvedValue(undefined);
jest.mock('pg', () => ({
  Pool: jest.fn().mockImplementation(() => ({
    query: mockPrepare,
    end: mockEnd,
  })),
}));

// Mock app.listen to prevent the actual server from starting during tests
// and to allow us to control its callback execution.
const mockServer = { setTimeout: jest.fn() };
const mockAppListen = jest.fn((port, callback) => {
  if (callback) {
    callback(); // Immediately invoke the callback for app.listen
  }
  return mockServer; // return a mock server to avoid TypeError
});

jest.mock('express', () => {
  const actual = jest.requireActual('express');
  const mockExpress = () => ({
    use: jest.fn(),
    get: jest.fn(),
    set: jest.fn(),
    listen: mockAppListen,
  });
  // Attach json and urlencoded middleware creators
  mockExpress.json = actual.json;
  mockExpress.raw = actual.raw;
  mockExpress.urlencoded = actual.urlencoded;
  // Expose Router for routers imported from express
  mockExpress.Router = actual.Router;
  return {
    __esModule: true,
    default: mockExpress,
    json: actual.json,
    urlencoded: actual.urlencoded,
    raw: actual.raw,
    Router: actual.Router,
  };
});


describe('Cron job scheduling in src/index.ts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.FRONTEND_URL = 'https://app.example.test';
    process.env.MESSAGE_PASSCODE_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
    // Reset NODE_ENV if it affects execution path; assuming 'development' or 'production'
    // process.env.NODE_ENV = 'development'; 
  });

  test('does not accept traffic if the link migration fails', async () => {
    const previous = process.exitCode;
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockPrepare.mockRejectedValueOnce(new Error('migration failed'));
    try {
      await jest.isolateModulesAsync(async () => {
        await import('./index');
      });
      expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('redeemed_reaction_id'));
      expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('single_use_only'));
      expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('upload_sha256'));
      expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('pending_signups'));
      expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('google_email_evidence'));
      expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('marketing_form'));
      expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('passcode_attempt_delay'));
      expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('passcode_encrypted'));
      expect(mockAppListen).not.toHaveBeenCalled();
      expect(mockEnd).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previous;
      log.mockRestore();
    }
  });

  test('refuses to serve messages without the encryption key', async () => {
    const previous = process.exitCode;
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    delete process.env.MESSAGE_PASSCODE_ENCRYPTION_KEY;
    try {
      await jest.isolateModulesAsync(async () => { await import('./index'); });
      await new Promise(resolve => setImmediate(resolve));
      expect(mockAppListen).not.toHaveBeenCalled();
      expect(mockEnd).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previous;
      log.mockRestore();
    }
  });

  test('should schedule deleteInactiveAccounts job correctly', async () => {
    // Dynamically import src/index.ts to execute its top-level code
    // which includes setting up the cron job inside app.listen's callback.
    // The import needs to be inside the test or a setup function that runs after mocks are established.
    await jest.isolateModulesAsync(async () => {
      await import('./index');
    });

    // Check that app.listen was called, which triggers the cron scheduling
    await new Promise(resolve => setImmediate(resolve));
    expect(mockAppListen).toHaveBeenCalled();

    // Verify cron.schedule was called
    expect(cron.schedule).toHaveBeenCalledTimes(1);
    expect(cron.schedule).toHaveBeenCalledWith(
      '0 0 * * *', // Correct cron string: daily at midnight
      expect.any(Function), // The wrapper function that calls deleteInactiveAccounts
      {
        timezone: "UTC" // Correct timezone
      }
    );

    // Optionally, execute the scheduled function to test its behavior (e.g., error handling)
    const scheduledFn = (cron.schedule as jest.Mock).mock.calls[0][1];
    await scheduledFn(); // Execute the function passed to cron.schedule

    // Check that deleteInactiveAccounts was called by the scheduled function
    expect(deleteInactiveAccounts).toHaveBeenCalledTimes(1);
  });

  test('scheduled function handles errors from deleteInactiveAccounts', async () => {
    // Import src/index again or ensure it's imported in a way that mocks apply per test
    await jest.isolateModulesAsync(async () => {
      await import('./index');
    });
    
    await new Promise(resolve => setImmediate(resolve));
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    (deleteInactiveAccounts as jest.Mock).mockRejectedValueOnce(new Error('Test job error'));

    const scheduledFn = (cron.schedule as jest.Mock).mock.calls[0][1];
    await scheduledFn();

    expect(deleteInactiveAccounts).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Scheduled job: deleteInactiveAccounts encountered an error:',
      expect.any(Error)
    );
    
    consoleErrorSpy.mockRestore();
  });
});
