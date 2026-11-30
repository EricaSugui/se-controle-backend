import { chaveDoArquivo, nomeParaDownload, sha256, tipoPelosBytes } from './arquivo';

const bytes = (...b: number[]) => Buffer.from(b);
const texto = (t: string) => Buffer.from(t, 'latin1');

describe('tipoPelosBytes', () => {
  it('reconhece JPEG, PNG, WebP, HEIC e PDF pelos bytes', () => {
    expect(tipoPelosBytes(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0))?.tipo_conteudo).toBe('image/jpeg');
    expect(tipoPelosBytes(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))?.tipo_conteudo).toBe('image/png');
    expect(tipoPelosBytes(Buffer.concat([texto('RIFF'), bytes(0, 0, 0, 0), texto('WEBP')]))?.tipo_conteudo).toBe('image/webp');
    expect(tipoPelosBytes(Buffer.concat([bytes(0, 0, 0, 24), texto('ftypheic')]))?.tipo_conteudo).toBe('image/heic');
    expect(tipoPelosBytes(texto('%PDF-1.7\n'))?.tipo_conteudo).toBe('application/pdf');
  });

  it('recusa o que não é imagem nem PDF, mesmo com cara de arquivo aceito', () => {
    expect(tipoPelosBytes(texto('<html><script>alert(1)</script>'))).toBeNull();
    expect(tipoPelosBytes(texto('MZ executável'))).toBeNull();
    expect(tipoPelosBytes(Buffer.concat([bytes(0, 0, 0, 24), texto('ftypmp42')]))).toBeNull(); // vídeo
    expect(tipoPelosBytes(Buffer.alloc(0))).toBeNull();
  });
});

describe('sha256', () => {
  it('é estável e bate com o valor conhecido', () => {
    expect(sha256(texto('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('chaveDoArquivo', () => {
  it('fica sob a casa, sem nome original, e nunca repete', () => {
    const a = chaveDoArquivo(7, 'jpg');
    expect(a).toMatch(/^casas\/7\/[0-9a-f-]{36}\.jpg$/);
    expect(chaveDoArquivo(7, 'jpg')).not.toBe(a);
  });
});

describe('nomeParaDownload', () => {
  it('limpa caminho e caracteres de controle; sem nome, usa um genérico', () => {
    expect(nomeParaDownload('nota "fiscal"/../x.pdf', 'pdf')).toBe('nota _fiscal__.._x.pdf');
    expect(nomeParaDownload(null, 'jpg')).toBe('comprovante.jpg');
    expect(nomeParaDownload('   ', 'png')).toBe('comprovante.png');
  });
});
