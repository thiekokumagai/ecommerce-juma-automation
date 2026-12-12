// O app não acessa mais o banco: a fila fica na API Pod & Mais (rotas /api/juma/queue).
// Apagar registros da fila não tem rota na API de propósito. Faça direto no banco, por quem tem acesso.
console.error('Este script foi desativado: o app não tem mais acesso ao banco.');
console.error('Para ver a fila use: npm run queue:list [STATUS]');
process.exitCode = 1;
