// Synthetic readback for a disposable paired draft. Rebuild exactly the
// same nodes and timestamp in a fresh launcher process after a lost ack.
module.exports = function history(mode, data, [parent, user, answer], created, text) {
  const message = {id:user,author:{role:'user'},status:'finished_successfully',
    create_time:created,content:{content_type:'text',parts:[text]}};
  data.mapping[user] = {id:user,parent,message};
  data.mapping[answer] = {id:answer,parent:user,message:{id:answer,author:{role:'assistant'},
    status:'finished_successfully',end_turn:true}};
  data.current_node=answer;
  switch (mode) {
    case 'valid': break;
    case 'pending': Object.assign(data.mapping[answer].message,{status:'in_progress',end_turn:false}); break;
    case 'failed': message.status='failed'; break;
    case 'hidden': message.metadata={is_visually_hidden_from_conversation:true}; break;
    case 'stale': message.create_time-=3600; break;
    case 'offbranch': data.current_node=parent; break;
    case 'mismatch': data.mapping[user].id=answer; break;
    case 'unsupported': return 2;
    default: throw new Error('unexpected synthetic receipt case');
  }
  return 1;
};
