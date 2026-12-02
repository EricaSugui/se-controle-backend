import { perguntaDeRepetido, type CopiaGuardada } from './repetido';

const copia: CopiaGuardada = { mesmoArquivo: true, arquivado: false, enviadoEm: '02/12/2026', despesa: null };
const apagada = { apagadoEm: '01/12/2026', peloPrazo: false, pelaPropriaPessoa: true };

describe('perguntaDeRepetido', () => {
  it('sem cópia nenhuma não pergunta', () => {
    expect(perguntaDeRepetido([], null)).toBeNull();
  });

  it('diz onde está a cópia', () => {
    expect(perguntaDeRepetido([copia], null)).toEqual({
      codigo: 'comprovante_repetido',
      titulo: 'Parece repetido',
      mensagem: 'Este arquivo já foi enviado nesta casa em 02/12/2026 e está na caixa de entrada, sem despesa.',
    });
    expect(perguntaDeRepetido([{ ...copia, mesmoArquivo: false, despesa: 'Mercado', despesaEm: '29/11/2026' }], null)?.mensagem).toBe(
      'Esta nota fiscal (mesma chave de acesso) já foi enviada nesta casa em 02/12/2026 e está ligada à despesa "Mercado", de 29/11/2026.'
    );
    expect(perguntaDeRepetido([{ ...copia, arquivado: true }], null)?.mensagem).toMatch(/está nos Arquivados\.$/);
  });

  it('com várias, mostra a ativa e ligada a uma despesa, e conta as outras', () => {
    const p = perguntaDeRepetido([{ ...copia, arquivado: true, despesa: 'Antiga' }, copia, { ...copia, despesa: 'Mercado' }], apagada);
    expect(p?.codigo).toBe('comprovante_repetido'); // a cópia guardada vem antes da apagada
    expect(p?.mensagem).toBe('Este arquivo já foi enviado nesta casa em 02/12/2026 e está ligado à despesa "Mercado". Há mais 2 cópias.');
  });

  it('arquivo apagado: por quem, quando e por quê', () => {
    expect(perguntaDeRepetido([], apagada)).toEqual({
      codigo: 'comprovante_apagado',
      titulo: 'Você já tinha apagado este arquivo',
      mensagem: 'Ele foi apagado para sempre em 01/12/2026.',
    });
    expect(perguntaDeRepetido([], { ...apagada, pelaPropriaPessoa: false })?.titulo).toBe('Este arquivo já tinha sido apagado');
    expect(perguntaDeRepetido([], { ...apagada, peloPrazo: true, pelaPropriaPessoa: false })?.mensagem).toMatch(/prazo de guarda/);
  });
});
