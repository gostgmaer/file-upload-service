const { globalErrorHandler } = require('../../src/middleware/errorHandler');

function run(err) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), setHeader: jest.fn(), req: {} };
  globalErrorHandler(err, { originalUrl: '/api/files', method: 'GET', headers: {} }, res, jest.fn());
  return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
}

describe('globalErrorHandler', () => {
  it.each(['MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoServerSelectionError', 'MongoPoolClearedError', 'MongooseServerSelectionError'])(
    'answers 503 without driver details for %s',
    (name) => {
      const { status, body } = run(Object.assign(new Error('db-host.internal:27017 timed out'), { name }));
      expect(status).toBe(503);
      expect(JSON.stringify(body)).not.toContain('db-host.internal');
    },
  );

  it('keeps unknown errors as a generic 500', () => {
    const { status, body } = run(new Error('secret detail'));
    expect(status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('secret detail');
  });
});
