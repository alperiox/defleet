"""Reject Whisper vocabulary-list echoes while preserving short genuine name phrases."""
import re
from difflib import SequenceMatcher

def is_prompt_echo(text,prompt):
    words=re.findall(r'[^\W_]+',text.casefold());hint=re.findall(r'[^\W_]+',prompt.casefold())
    if len(words)<4 or not hint:return False
    if ''.join(words) in ''.join(hint):return True
    run=SequenceMatcher(None,words,hint,autojunk=False).find_longest_match(0,len(words),0,len(hint))
    return run.size*5>=len(words)*4

def transcribe_text(transcribe,audio,prompt,**options):
    result=transcribe(audio,initial_prompt=prompt,**options)
    kept=[segment['text'] for segment in result.get('segments',[]) if not (segment.get('no_speech_prob',0)>.5 and segment.get('avg_logprob',0)<-.8)]
    text=''.join(kept).strip() if result.get('segments') else result.get('text','').strip()
    return '' if is_prompt_echo(text,prompt) else text
