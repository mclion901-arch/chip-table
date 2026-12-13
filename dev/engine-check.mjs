import * as E from '../engine.js';
let ts=1000,n=0; const A=(type,by,o={})=>({id:'a'+(++n),type,by,ts:++ts,...o});
let s=null; const go=a=>{const r=E.apply(s,a); if(typeof r==='string'){console.log('ERR',a.type,a.kind||'',r);return false} s=r; return true};
go(A('setup','h',{cfg:{start:1000,sb:5,bb:10},name:'Host',av:'red',seat:0}));
go(A('sit','b',{pid:'b',name:'Bo',av:'blue',seat:3}));
go(A('sit','c',{pid:'c',name:'Cy',av:'green',seat:5}));
go(A('deal','h'));
const st=()=>console.log(s.street,'turn',s.turn,'cb',s.cb,s.players.map(p=>`${p.name}:${p.stack}/${p.bet}${p.folded?'F':''}${p.allIn?'A':''}`).join(' '),'pot',E.potTotal(s));
st();
go(A('act',s.turn,{pid:s.turn,kind:'raise',to:15})); // below min -> err
go(A('act',s.turn,{pid:s.turn,kind:'raise',to:30})); st();
go(A('act',s.turn,{pid:s.turn,kind:'call'})); st();
go(A('act',s.turn,{pid:s.turn,kind:'call'})); st();
go(A('act',s.turn,{pid:s.turn,kind:'check'}));go(A('act',s.turn,{pid:s.turn,kind:'raise',to:200}));st();
go(A('act',s.turn,{pid:s.turn,kind:'raise',to:2000}));st(); // all in 970
go(A('act',s.turn,{pid:s.turn,kind:'fold'}));st();
go(A('act',s.turn,{pid:s.turn,kind:'call'}));st(); console.log(JSON.stringify(s.pots));
go(A('award','c',{pot:0,winners:['b','c']}));st(); console.log(s.last, s.log.slice(0,3).map(l=>l.m));
go(A('undo','c'));st();
go(A('award','c',{pot:0,winners:['c']}));st();
go(A('rebuy','b',{pid:'b'}));
go(A('deal','h'));st(); console.log('dealer seat',s.dseat,'sb',s.sbId,'bb',s.bbId);
console.log(E.ledger(s), E.settleUp(E.ledger(s)));
console.log(E.denoms(5,10),E.denoms(1,2),E.denoms(50,100), E.blindsAt({sb:5,bb:10},3), E.blindsAt({sb:25,bb:50},5));
// heads up with short all-in blinds
s=null;go(A('setup','h',{cfg:{start:100,sb:5,bb:10},name:'H',av:'x',seat:0}));go(A('sit','b',{pid:'b',name:'B',av:'y',seat:1}));
go(A('adjust','h',{pid:'b',stack:7}));go(A('deal','h'));st();
console.log('size',JSON.stringify(s).length);
// timers
s=null;go(A('setup','h',{cfg:{start:100,sb:5,bb:10,turnSecs:20},name:'H',av:'x',seat:0}));go(A('sit','b',{pid:'b',name:'B',av:'y',seat:1}));go(A('deal','h'));
console.log('deadline', E.deadline(s)-s.turnAt, 'turn', s.turn);
console.log('early timeout ->', E.apply(s,A('timeout','b',{pid:s.turn})));
ts+=21000; go(A('timeout','b',{pid:s.turn})); st();
go(A('clock','h',{pid:s.turn,secs:30})); console.log('clock', E.deadline(s)-ts);
ts+=31000; go(A('timeout','h',{pid:s.turn})); st(); console.log(s.log.slice(0,2).map(l=>l.m));
