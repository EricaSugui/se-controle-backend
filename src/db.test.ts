import pool from './db';

describe('pool do banco', () => {
  afterAll(() => pool.end());

  it('guarda a conexão ociosa por alguns minutos, para não reconectar a cada pausa', () => {
    expect(pool.options.idleTimeoutMillis).toBe(5 * 60 * 1000);
  });

  it('não derruba o processo quando o banco fecha uma conexão ociosa', () => {
    const registro = jest.spyOn(console, 'error').mockImplementation(() => {});
    // sem um ouvinte, o EventEmitter lança o erro e a API cai
    expect(() => pool.emit('error', new Error('connection terminated'), {} as never)).not.toThrow();
    expect(registro).toHaveBeenCalled();
    registro.mockRestore();
  });
});
