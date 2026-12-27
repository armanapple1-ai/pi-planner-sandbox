"""Weekend remote list: prepares the combined file, asks before sending, then clears columns C-D.

The logic lives in remote_list.py (next to this file); edit the folders and recipient there.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from remote_list import main

if __name__ == "__main__":
    sys.exit(main('weekend'))
